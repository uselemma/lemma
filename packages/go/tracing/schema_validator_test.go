package lemma

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"
)

const contractSchemaRelativePath = "../../../contract/trace-contract.v1.schema.json"
const contractFixturesRelativeDir = "../../../contract/fixtures"

var uuidFormatPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// traceContractValidator validates JSON payloads directly against
// contract/trace-contract.v1.schema.json (Draft 2020-12) using only the Go
// standard library, including $ref with sibling keywords, allOf/oneOf/if/then/
// not, unevaluatedProperties, format checks, sentinel schemas, and cross-field
// invariants.
type traceContractValidator struct {
	root        map[string]any
	defs        map[string]map[string]any
	regexCache  map[string]*regexp.Regexp
	truncSchema map[string]any
	dedupSchema map[string]any
}

func loadTraceContractValidator(t *testing.T) *traceContractValidator {
	t.Helper()
	raw, err := os.ReadFile(contractSchemaRelativePath)
	if err != nil {
		t.Fatalf("read contract schema %s: %v", contractSchemaRelativePath, err)
	}
	doc, err := decodeJSONValue(raw)
	if err != nil {
		t.Fatalf("decode contract schema: %v", err)
	}
	root, ok := doc.(map[string]any)
	if !ok {
		t.Fatalf("contract schema root is not an object")
	}
	defs := map[string]map[string]any{}
	if rawDefs, ok := root["$defs"].(map[string]any); ok {
		for name, entry := range rawDefs {
			if obj, ok := entry.(map[string]any); ok {
				defs[name] = obj
			}
		}
	}
	if defs["TruncationSentinel"] == nil || defs["DeduplicationSentinel"] == nil {
		t.Fatalf("contract schema missing TruncationSentinel or DeduplicationSentinel in $defs")
	}
	return &traceContractValidator{
		root:        root,
		defs:        defs,
		regexCache:  map[string]*regexp.Regexp{},
		truncSchema: defs["TruncationSentinel"],
		dedupSchema: defs["DeduplicationSentinel"],
	}
}

func decodeJSONValue(raw []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, err
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, fmt.Errorf("unexpected trailing JSON token")
	}
	return value, nil
}

func (v *traceContractValidator) validateRaw(raw []byte) []string {
	doc, err := decodeJSONValue(raw)
	if err != nil {
		return []string{fmt.Sprintf("invalid JSON: %v", err)}
	}
	return v.validateValue(doc)
}

func (v *traceContractValidator) validateValue(doc any) []string {
	_, errs := v.evalSchema(v.root, doc, "")
	if len(errs) == 0 {
		v.validateSentinels(doc, "", &errs)
	}
	return errs
}

func (v *traceContractValidator) assertValidPayload(t *testing.T, raw []byte) {
	t.Helper()
	doc, err := decodeJSONValue(raw)
	if err != nil {
		t.Fatalf("invalid JSON payload: %v\n%s", err, raw)
	}
	if errs := v.validateValue(doc); len(errs) > 0 {
		t.Fatalf("payload failed trace-contract.v1.schema.json validation:\n%s\npayload:\n%s",
			strings.Join(errs, "\n"), raw)
	}
	if errs := checkCrossFieldInvariants(doc); len(errs) > 0 {
		t.Fatalf("payload failed cross-field invariants:\n%s\npayload:\n%s",
			strings.Join(errs, "\n"), raw)
	}
}

func (v *traceContractValidator) assertValidBehavioralPayload(t *testing.T, raw []byte) {
	t.Helper()
	v.assertValidPayload(t, raw)
	doc, err := decodeJSONValue(raw)
	if err != nil {
		t.Fatalf("invalid JSON payload: %v\n%s", err, raw)
	}
	if errs := checkBehavioralInvariants(doc); len(errs) > 0 {
		t.Fatalf("payload failed behavioral invariants:\n%s\npayload:\n%s",
			strings.Join(errs, "\n"), raw)
	}
}

func (v *traceContractValidator) compileRegex(pattern string) (*regexp.Regexp, error) {
	if cached, ok := v.regexCache[pattern]; ok {
		return cached, nil
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, err
	}
	v.regexCache[pattern] = re
	return re, nil
}

func (v *traceContractValidator) resolveRef(ref string) (map[string]any, error) {
	const prefix = "#/$defs/"
	if !strings.HasPrefix(ref, prefix) {
		return nil, fmt.Errorf("unsupported $ref %q", ref)
	}
	name := strings.TrimPrefix(ref, prefix)
	target, ok := v.defs[name]
	if !ok {
		return nil, fmt.Errorf("unknown $ref %q", ref)
	}
	return target, nil
}

func (v *traceContractValidator) evalSchema(schema map[string]any, val any, path string) (map[string]bool, []string) {
	evaluated := map[string]bool{}
	var errs []string
	loc := path
	if loc == "" {
		loc = "/"
	}

	// Draft 2020-12: $ref can be evaluated alongside sibling keywords.
	if ref, ok := schema["$ref"].(string); ok {
		target, err := v.resolveRef(ref)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", loc, err))
		} else {
			refEval, refErrs := v.evalSchema(target, val, path)
			if len(refErrs) == 0 {
				for k := range refEval {
					evaluated[k] = true
				}
			} else {
				errs = append(errs, refErrs...)
			}
		}
	}

	if wantType, ok := schema["type"].(string); ok {
		if !matchesType(wantType, val) {
			errs = append(errs, fmt.Sprintf("%s: expected type %s, got %T", loc, wantType, val))
			return nil, errs
		}
	}

	if wantConst, exists := schema["const"]; exists {
		if !jsonEqual(val, wantConst) {
			errs = append(errs, fmt.Sprintf("%s: must equal constant %v, got %v", loc, wantConst, val))
		}
	}

	if rawEnum, ok := schema["enum"].([]any); ok {
		matched := false
		for _, candidate := range rawEnum {
			if jsonEqual(val, candidate) {
				matched = true
				break
			}
		}
		if !matched {
			errs = append(errs, fmt.Sprintf("%s: value %v is not in enum %v", loc, val, rawEnum))
		}
	}

	if notSchema, ok := schema["not"].(map[string]any); ok {
		_, notErrs := v.evalSchema(notSchema, val, path)
		if len(notErrs) == 0 {
			errs = append(errs, fmt.Sprintf("%s: must NOT match 'not' subschema", loc))
		}
	}

	switch typed := val.(type) {
	case string:
		runeLen := utf8.RuneCountInString(typed)
		if minLen, ok := asFloat(schema["minLength"]); ok && float64(runeLen) < minLen {
			errs = append(errs, fmt.Sprintf("%s: string length %d < minLength %v", loc, runeLen, minLen))
		}
		if maxLen, ok := asFloat(schema["maxLength"]); ok && float64(runeLen) > maxLen {
			errs = append(errs, fmt.Sprintf("%s: string length %d > maxLength %v", loc, runeLen, maxLen))
		}
		if pattern, ok := schema["pattern"].(string); ok {
			if !matchesECMAPattern(v, pattern, typed, loc, &errs) {
				errs = append(errs, fmt.Sprintf("%s: string %q does not match pattern %q", loc, typed, pattern))
			}
		}
		if format, ok := schema["format"].(string); ok {
			if msg := checkFormat(format, typed); msg != "" {
				errs = append(errs, fmt.Sprintf("%s: %s", loc, msg))
			}
		}

	case json.Number:
		num, err := typed.Float64()
		if err == nil {
			if minimum, ok := asFloat(schema["minimum"]); ok && num < minimum {
				errs = append(errs, fmt.Sprintf("%s: number %v < minimum %v", loc, num, minimum))
			}
		}

	case []any:
		if maxItems, ok := asFloat(schema["maxItems"]); ok && float64(len(typed)) > maxItems {
			errs = append(errs, fmt.Sprintf("%s: array length %d > maxItems %v", loc, len(typed), maxItems))
		}
		if itemSchema, ok := schema["items"].(map[string]any); ok {
			for i, item := range typed {
				_, itemErrs := v.evalSchema(itemSchema, item, fmt.Sprintf("%s/%d", path, i))
				errs = append(errs, itemErrs...)
			}
		}

	case map[string]any:
		if minProps, ok := asFloat(schema["minProperties"]); ok && float64(len(typed)) < minProps {
			errs = append(errs, fmt.Sprintf("%s: object has %d properties, need at least %v", loc, len(typed), minProps))
		}
		if reqList, ok := schema["required"].([]any); ok {
			for _, req := range reqList {
				reqKey, _ := req.(string)
				if _, exists := typed[reqKey]; !exists {
					errs = append(errs, fmt.Sprintf("%s: missing required property %q", loc, reqKey))
				}
			}
		}
		props, _ := schema["properties"].(map[string]any)
		for key, propVal := range typed {
			if propSchema, exists := props[key].(map[string]any); exists {
				evaluated[key] = true
				_, propErrs := v.evalSchema(propSchema, propVal, path+"/"+key)
				errs = append(errs, propErrs...)
			}
		}
		if addProps, exists := schema["additionalProperties"]; exists {
			switch ap := addProps.(type) {
			case bool:
				if !ap {
					for _, key := range sortedMapKeys(typed) {
						if _, inProps := props[key]; !inProps {
							errs = append(errs, fmt.Sprintf("%s: must NOT have additional properties (%s)", loc, key))
						}
					}
				} else {
					for key := range typed {
						evaluated[key] = true
					}
				}
			case map[string]any:
				for _, key := range sortedMapKeys(typed) {
					if _, inProps := props[key]; !inProps {
						evaluated[key] = true
						_, apErrs := v.evalSchema(ap, typed[key], path+"/"+key)
						errs = append(errs, apErrs...)
					}
				}
			}
		}
	}

	if allOf, ok := schema["allOf"].([]any); ok {
		for _, item := range allOf {
			sub, ok := item.(map[string]any)
			if !ok {
				continue
			}
			subEval, subErrs := v.evalSchema(sub, val, path)
			if len(subErrs) == 0 {
				for k := range subEval {
					evaluated[k] = true
				}
			} else {
				errs = append(errs, subErrs...)
			}
		}
	}

	if oneOf, ok := schema["oneOf"].([]any); ok {
		matches := 0
		var winningEval map[string]bool
		for _, item := range oneOf {
			sub, ok := item.(map[string]any)
			if !ok {
				continue
			}
			subEval, subErrs := v.evalSchema(sub, val, path)
			if len(subErrs) == 0 {
				matches++
				winningEval = subEval
			}
		}
		if matches != 1 {
			errs = append(errs, fmt.Sprintf("%s: must match exactly 1 schema in oneOf (matched %d)", loc, matches))
		} else {
			for k := range winningEval {
				evaluated[k] = true
			}
		}
	}

	if ifSchema, ok := schema["if"].(map[string]any); ok {
		ifEval, ifErrs := v.evalSchema(ifSchema, val, path)
		if len(ifErrs) == 0 {
			for k := range ifEval {
				evaluated[k] = true
			}
			if thenSchema, ok := schema["then"].(map[string]any); ok {
				thenEval, thenErrs := v.evalSchema(thenSchema, val, path)
				if len(thenErrs) == 0 {
					for k := range thenEval {
						evaluated[k] = true
					}
				} else {
					errs = append(errs, thenErrs...)
				}
			}
		} else if elseSchema, ok := schema["else"].(map[string]any); ok {
			elseEval, elseErrs := v.evalSchema(elseSchema, val, path)
			if len(elseErrs) == 0 {
				for k := range elseEval {
					evaluated[k] = true
				}
			} else {
				errs = append(errs, elseErrs...)
			}
		}
	}

	if uneval, ok := schema["unevaluatedProperties"].(bool); ok && !uneval {
		if obj, isObj := val.(map[string]any); isObj {
			for _, key := range sortedMapKeys(obj) {
				if !evaluated[key] {
					errs = append(errs, fmt.Sprintf("%s: must NOT have unevaluated properties (%s)", loc, key))
				}
			}
		}
	}

	if len(errs) > 0 {
		return nil, errs
	}
	return evaluated, nil
}

// matchesECMAPattern handles ECMA-262 whitespace semantics (\s / \S including
// Unicode spaces and BOM \uFEFF) for the schema's whitespace-sensitive
// patterns, and falls back to Go regexp for all other patterns.
func matchesECMAPattern(v *traceContractValidator, pattern, s, loc string, errs *[]string) bool {
	switch pattern {
	case `\S`:
		for _, r := range s {
			if !unicode.IsSpace(r) && r != '\uFEFF' {
				return true
			}
		}
		return false
	case `^\S(?:[^\r\n\t]*\S)?$`:
		if s == "" {
			return false
		}
		if strings.ContainsAny(s, "\r\n\t") {
			return false
		}
		first, _ := utf8.DecodeRuneInString(s)
		last, _ := utf8.DecodeLastRuneInString(s)
		if unicode.IsSpace(first) || first == '\uFEFF' || unicode.IsSpace(last) || last == '\uFEFF' {
			return false
		}
		return true
	}
	re, err := v.compileRegex(pattern)
	if err != nil {
		*errs = append(*errs, fmt.Sprintf("%s: invalid regex %q: %v", loc, pattern, err))
		return false
	}
	return re.MatchString(s)
}

func (v *traceContractValidator) validateSentinels(node any, path string, errs *[]string) {
	switch typed := node.(type) {
	case []any:
		for i, item := range typed {
			v.validateSentinels(item, fmt.Sprintf("%s/%d", path, i), errs)
		}
	case map[string]any:
		if _, hasTrunc := typed[truncationMarkerKey]; hasTrunc {
			_, sErrs := v.evalSchema(v.truncSchema, typed, path)
			*errs = append(*errs, sErrs...)
			return
		}
		if _, hasDedup := typed[dedupMarkerKey]; hasDedup {
			_, sErrs := v.evalSchema(v.dedupSchema, typed, path)
			*errs = append(*errs, sErrs...)
			return
		}
		for _, key := range sortedMapKeys(typed) {
			v.validateSentinels(typed[key], path+"/"+key, errs)
		}
	}
}

func matchesType(want string, val any) bool {
	switch want {
	case "object":
		_, ok := val.(map[string]any)
		return ok
	case "array":
		_, ok := val.([]any)
		return ok
	case "string":
		_, ok := val.(string)
		return ok
	case "boolean":
		_, ok := val.(bool)
		return ok
	case "null":
		return val == nil
	case "number":
		num, ok := val.(json.Number)
		if !ok {
			return false
		}
		f, err := num.Float64()
		return err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	case "integer":
		num, ok := val.(json.Number)
		if !ok {
			return false
		}
		rat, ok := new(big.Rat).SetString(num.String())
		return ok && rat.IsInt()
	default:
		return false
	}
}

func checkFormat(format, val string) string {
	switch format {
	case "uuid":
		if !uuidFormatPattern.MatchString(val) {
			return fmt.Sprintf("invalid uuid format %q", val)
		}
	case "date-time":
		if _, err := time.Parse(time.RFC3339Nano, val); err != nil {
			return fmt.Sprintf("invalid date-time format %q: %v", val, err)
		}
	case "uri":
		if !isValidRFC3986URI(val) {
			return fmt.Sprintf("invalid uri format %q", val)
		}
	}
	return ""
}

func asFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case float64:
		return n, true
	case int:
		return float64(n), true
	default:
		return 0, false
	}
}

func jsonEqual(a, b any) bool {
	if aNum, okA := asFloat(a); okA {
		if bNum, okB := asFloat(b); okB {
			return aNum == bNum
		}
		return false
	}
	switch ta := a.(type) {
	case nil:
		return b == nil
	case bool:
		tb, ok := b.(bool)
		return ok && ta == tb
	case string:
		tb, ok := b.(string)
		return ok && ta == tb
	case []any:
		tb, ok := b.([]any)
		if !ok || len(ta) != len(tb) {
			return false
		}
		for i := range ta {
			if !jsonEqual(ta[i], tb[i]) {
				return false
			}
		}
		return true
	case map[string]any:
		tb, ok := b.(map[string]any)
		if !ok || len(ta) != len(tb) {
			return false
		}
		for k, va := range ta {
			vb, exists := tb[k]
			if !exists || !jsonEqual(va, vb) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func sortedMapKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// checkCrossFieldInvariants mirrors scripts/trace-contract.mjs so Go
// conformance tests enforce the same cross-field rules.
func checkCrossFieldInvariants(doc any) []string {
	var errs []string
	root, ok := doc.(map[string]any)
	if !ok {
		return errs
	}
	trace, ok := root["trace"].(map[string]any)
	if !ok {
		return errs
	}

	traceStatus, _ := trace["status"].(string)
	_, traceHasErr := trace["error"].(string)
	_, traceHasOutput := trace["output"]
	if (traceStatus == "ERROR" || traceHasErr) && traceHasOutput {
		errs = append(errs, "/trace/output: output must be omitted when trace status is ERROR or error is set")
	}

	spans, _ := trace["spans"].([]any)
	seenIDs := map[string]bool{}
	for i, item := range spans {
		span, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if id, ok := span["id"].(string); ok {
			if seenIDs[id] {
				errs = append(errs, fmt.Sprintf("/trace/spans/%d/id: duplicate span id %q", i, id))
			}
			seenIDs[id] = true
		}
		status, _ := span["status"].(string)
		errStr, hasErr := span["error"].(string)
		_, spanHasOutput := span["output"]
		if (status == "ERROR" || hasErr) && spanHasOutput {
			errs = append(errs, fmt.Sprintf("/trace/spans/%d/output: output must be omitted when span status is ERROR or error is set", i))
		}
		if span["type"] == "generation" && span["finish_reason"] == "error" {
			if status != "ERROR" || errStr == "" {
				errs = append(errs, fmt.Sprintf("/trace/spans/%d: finish_reason \"error\" requires status \"ERROR\" and non-empty error", i))
			}
		}
	}
	for i, item := range spans {
		span, ok := item.(map[string]any)
		if !ok {
			continue
		}
		parentID, hasParent := span["parent_id"].(string)
		if !hasParent {
			continue
		}
		if !seenIDs[parentID] {
			errs = append(errs, fmt.Sprintf("/trace/spans/%d/parent_id: parent_id %q does not match any span id in trace.spans", i, parentID))
		}
		if id, ok := span["id"].(string); ok && parentID == id {
			errs = append(errs, fmt.Sprintf("/trace/spans/%d/parent_id: span %q cannot be its own parent", i, id))
		}
	}
	return errs
}

func parseTimestampField(obj map[string]any, key string) (time.Time, bool) {
	raw, ok := obj[key].(string)
	if !ok || raw == "" {
		return time.Time{}, false
	}
	parsed, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, false
	}
	return parsed, true
}

// checkBehavioralInvariants enforces behavioral & semantic guarantees beyond
// JSON Schema:
//  1. Parent-before-child ordering in trace.spans[]
//  2. Temporal containment (parent.started_at <= child.started_at and
//     child.ended_at <= parent.ended_at, and all spans within trace bounds)
//  3. time_to_first_token_ms <= duration_ms (when both are known)
//  4. Causal tool-call ID integrity (assistant tool_calls[].id <-> executed
//     tool span tool_call_id <-> replayed role: "tool" tool_call_id/name/is_error)
func checkBehavioralInvariants(doc any) []string {
	var errs []string
	root, ok := doc.(map[string]any)
	if !ok {
		return errs
	}
	trace, ok := root["trace"].(map[string]any)
	if !ok {
		return errs
	}

	traceStart, hasTraceStart := parseTimestampField(trace, "started_at")
	traceEnd, hasTraceEnd := parseTimestampField(trace, "ended_at")
	if hasTraceStart && hasTraceEnd && traceEnd.Before(traceStart) {
		errs = append(errs, "/trace: ended_at is before started_at")
	}

	spans, _ := trace["spans"].([]any)

	type executedToolInfo struct {
		name    string
		isError bool
	}
	executedTools := map[string]executedToolInfo{}
	for i, item := range spans {
		span, ok := item.(map[string]any)
		if !ok || span["type"] != "tool" {
			continue
		}
		callID, ok := span["tool_call_id"].(string)
		if !ok || callID == "" {
			continue
		}
		if _, dup := executedTools[callID]; dup {
			errs = append(errs, fmt.Sprintf("/trace/spans/%d/tool_call_id: duplicate executed tool_call_id %q", i, callID))
			continue
		}
		toolName, _ := span["tool_name"].(string)
		if toolName == "" {
			toolName, _ = span["name"].(string)
		}
		errStr, _ := span["error"].(string)
		executedTools[callID] = executedToolInfo{
			name:    toolName,
			isError: span["status"] == "ERROR" || errStr != "",
		}
	}

	seenSpans := map[string]map[string]any{}
	assistantCalls := map[string]string{}

	for i, item := range spans {
		span, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id, _ := span["id"].(string)
		sStart, hasSStart := parseTimestampField(span, "started_at")
		sEnd, hasSEnd := parseTimestampField(span, "ended_at")
		if hasSStart && hasSEnd && sEnd.Before(sStart) {
			errs = append(errs, fmt.Sprintf("/trace/spans/%d: ended_at is before started_at", i))
		}
		if hasTraceStart && hasSStart && sStart.Before(traceStart) {
			errs = append(errs, fmt.Sprintf("/trace/spans/%d/started_at: span started before trace root", i))
		}
		if hasTraceEnd && hasSEnd && sEnd.After(traceEnd) {
			errs = append(errs, fmt.Sprintf("/trace/spans/%d/ended_at: span ended after trace root", i))
		}

		if parentID, hasParent := span["parent_id"].(string); hasParent && parentID != "" {
			parent, seen := seenSpans[parentID]
			if !seen {
				errs = append(errs, fmt.Sprintf("/trace/spans/%d/parent_id: parent %q must appear before child %q in trace.spans", i, parentID, id))
			} else {
				pStart, hasPStart := parseTimestampField(parent, "started_at")
				pEnd, hasPEnd := parseTimestampField(parent, "ended_at")
				if hasPStart && hasSStart && sStart.Before(pStart) {
					errs = append(errs, fmt.Sprintf("/trace/spans/%d/started_at: child started before parent %q", i, parentID))
				}
				if hasPEnd && hasSEnd && sEnd.After(pEnd) {
					errs = append(errs, fmt.Sprintf("/trace/spans/%d/ended_at: child ended after parent %q", i, parentID))
				}
			}
		}

		if ttft, hasTTFT := asFloat(span["time_to_first_token_ms"]); hasTTFT {
			if ttft < 0 {
				errs = append(errs, fmt.Sprintf("/trace/spans/%d/time_to_first_token_ms: negative TTFT %v", i, ttft))
			} else if dur, hasDur := asFloat(span["duration_ms"]); hasDur {
				if ttft > dur {
					errs = append(errs, fmt.Sprintf("/trace/spans/%d/time_to_first_token_ms: %v exceeds duration_ms %v", i, ttft, dur))
				}
			} else if hasSStart && hasSEnd {
				inferred := float64(sEnd.Sub(sStart).Milliseconds())
				// When duration_ms is omitted and started_at == ended_at, duration is
				// unknown (ingest infers it from the parent); only enforce when positive.
				if inferred > 0 && ttft > inferred {
					errs = append(errs, fmt.Sprintf("/trace/spans/%d/time_to_first_token_ms: %v exceeds inferred duration %v", i, ttft, inferred))
				}
			}
		}

		if span["type"] == "generation" {
			historyCalls := map[string]string{}
			if inMsgs, ok := span["llm_input_messages"].([]any); ok {
				for mIdx, rawMsg := range inMsgs {
					msg, ok := rawMsg.(map[string]any)
					if !ok {
						continue
					}
					switch msg["role"] {
					case "assistant":
						if calls, ok := msg["tool_calls"].([]any); ok {
							for _, rawCall := range calls {
								if call, ok := rawCall.(map[string]any); ok {
									cID, _ := call["id"].(string)
									cName, _ := call["name"].(string)
									if cID != "" && cName != "" {
										historyCalls[cID] = cName
									}
								}
							}
						}
					case "tool":
						cID, _ := msg["tool_call_id"].(string)
						cName, _ := msg["name"].(string)
						isErr, hasIsErr := msg["is_error"].(bool)
						wantName, okHist := historyCalls[cID]
						if !okHist {
							wantName, okHist = assistantCalls[cID]
						}
						if !okHist {
							errs = append(errs, fmt.Sprintf("/trace/spans/%d/llm_input_messages/%d: replayed tool_call_id %q has no prior assistant tool_call", i, mIdx, cID))
						} else if wantName != cName {
							errs = append(errs, fmt.Sprintf("/trace/spans/%d/llm_input_messages/%d: replayed tool name %q != assistant tool_call name %q", i, mIdx, cName, wantName))
						}
						if execInfo, hasExec := executedTools[cID]; hasExec {
							if execInfo.name != "" && execInfo.name != cName {
								errs = append(errs, fmt.Sprintf("/trace/spans/%d/llm_input_messages/%d: replayed tool name %q != executed tool span name %q", i, mIdx, cName, execInfo.name))
							}
							if hasIsErr && execInfo.isError != isErr {
								errs = append(errs, fmt.Sprintf("/trace/spans/%d/llm_input_messages/%d: replayed is_error=%v != executed tool span error=%v", i, mIdx, isErr, execInfo.isError))
							}
						}
					}
				}
			}
			if outMsgs, ok := span["llm_output_messages"].([]any); ok {
				for _, rawMsg := range outMsgs {
					msg, ok := rawMsg.(map[string]any)
					if !ok || msg["role"] != "assistant" {
						continue
					}
					if calls, ok := msg["tool_calls"].([]any); ok {
						for _, rawCall := range calls {
							if call, ok := rawCall.(map[string]any); ok {
								cID, _ := call["id"].(string)
								cName, _ := call["name"].(string)
								if cID != "" && cName != "" {
									assistantCalls[cID] = cName
								}
							}
						}
					}
				}
			}
		}

		if id != "" {
			seenSpans[id] = span
		}
	}

	// Verify executed tool spans matching assistant tool_calls agree on tool name.
	for callID, execInfo := range executedTools {
		if wantName, ok := assistantCalls[callID]; ok && execInfo.name != "" && execInfo.name != wantName {
			errs = append(errs, fmt.Sprintf("/trace/spans: executed tool_call_id %q has name %q != assistant tool_call name %q", callID, execInfo.name, wantName))
		}
	}

	return errs
}

func TestSchemaValidatorAcceptsAllGoldenFixtures(t *testing.T) {
	validator := loadTraceContractValidator(t)
	entries, err := os.ReadDir(contractFixturesRelativeDir)
	if err != nil {
		t.Fatalf("read fixtures dir: %v", err)
	}
	count := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		count++
		t.Run(entry.Name(), func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(contractFixturesRelativeDir, entry.Name()))
			if err != nil {
				t.Fatal(err)
			}
			validator.assertValidPayload(t, raw)
		})
	}
	if count < 5 {
		t.Fatalf("expected at least 5 golden fixtures, validated %d", count)
	}
}

func TestSchemaValidatorRejectsNegativeCases(t *testing.T) {
	validator := loadTraceContractValidator(t)
	cases := map[string]string{
		"wrong schema_version":          `{"schema_version":2,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[]}}`,
		"missing schema_version":        `{"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[]}}`,
		"invalid project_id":            `{"schema_version":1,"project_id":"not-a-uuid","trace":{"name":"a","spans":[]}}`,
		"extra envelope key":            `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","extra":true,"trace":{"name":"a","spans":[]}}`,
		"trailing json tokens":          `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[]}} {}`,
		"invalid span type":             `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"s","type":"llm"}]}}`,
		"model on tool span":            `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"t","type":"tool","model":"gpt-4o"}]}}`,
		"tool_call_id on generation":    `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","tool_call_id":"call_1"}]}}`,
		"assistant missing content/tc":  `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","llm_output_messages":[{"role":"assistant"}]}]}}`,
		"blank tool_call id":            `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","llm_output_messages":[{"role":"assistant","content":"","tool_calls":[{"id":"","name":"fn","arguments":"{}"}]}]}]}}`,
		"tool message missing is_error": `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","llm_input_messages":[{"role":"tool","tool_call_id":"c1","name":"fn","content":"ok"}]}]}}`,
		"tool message blank name":       `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","llm_input_messages":[{"role":"tool","tool_call_id":"c1","name":"","content":"ok","is_error":false}]}]}}`,
		"image data uri":                `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","llm_input_messages":[{"role":"user","content":[{"type":"image","url":"data:image/png;base64,AAAA"}]}]}]}}`,
		"image uri with spaces":         `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","llm_input_messages":[{"role":"user","content":[{"type":"image","url":"https://example.com/my photo.png"}]}]}]}}`,
		"image block with text field":   `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","llm_input_messages":[{"role":"user","content":[{"type":"image","text":"bad"}]}]}]}}`,
		"empty usage":                   `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","usage":{}}]}}`,
		"large non-integer usage":       `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"g","type":"generation","usage":{"input_tokens":9007199254740993.5}}]}}`,
		"empty lemma.sdk.integration":   `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"s","type":"span","attributes":{"lemma.sdk.integration":""}}]}}`,
		"unicode nbsp trace name":       `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"\u00a0","spans":[]}}`,
		"bom padded environment":        `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","environment":"\ufeffprod","spans":[]}}`,
		"overlong environment":          `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","environment":"` + strings.Repeat("e", 65) + `","spans":[]}}`,
		"overlong release":              `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","release":"` + strings.Repeat("r", 201) + `","spans":[]}}`,
		"negative duration":             `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","duration_ms":-1,"spans":[]}}`,
		"bad truncation sentinel":       `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"s","type":"span","output":{"__lemma_truncated__":true,"kind":"payload_cap"}}]}}`,
		"bad dedup sentinel":            `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"name":"s","type":"span","input":{"__lemma_deduplicated__":true,"identical_to":"sibling.input","parent_id":"p1"}}]}}`,
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			if errs := validator.validateRaw([]byte(raw)); len(errs) == 0 {
				t.Errorf("expected %s to fail schema validation, but it passed", name)
			}
		})
	}
}

func TestCrossFieldInvariantsRejectViolations(t *testing.T) {
	cases := map[string]string{
		"trace error with output":        `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","status":"ERROR","error":"boom","output":"bad","spans":[]}}`,
		"trace error with null output":   `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","status":"ERROR","output":null,"spans":[]}}`,
		"span error with null output":    `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"s1","name":"s","type":"span","error":"boom","output":null}]}}`,
		"duplicate span ids":             `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"s1","name":"a","type":"span"},{"id":"s1","name":"b","type":"span"}]}}`,
		"dangling parent_id":             `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"s1","parent_id":"missing","name":"a","type":"span"}]}}`,
		"self parent_id":                 `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"s1","parent_id":"s1","name":"a","type":"span"}]}}`,
		"finish_reason error without ok": `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"g1","name":"g","type":"generation","finish_reason":"error","status":"OK"}]}}`,
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			doc, err := decodeJSONValue([]byte(raw))
			if err != nil {
				t.Fatal(err)
			}
			if errs := checkCrossFieldInvariants(doc); len(errs) == 0 {
				t.Errorf("expected %s to fail cross-field invariants, but it passed", name)
			}
		})
	}
}

func TestBehavioralInvariantsRejectViolations(t *testing.T) {
	cases := map[string]string{
		"child before parent":             `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","started_at":"2026-07-13T20:00:00.000Z","ended_at":"2026-07-13T20:00:01.000Z","spans":[{"id":"c1","parent_id":"p1","name":"c","type":"span","started_at":"2026-07-13T20:00:00.100Z","ended_at":"2026-07-13T20:00:00.200Z"},{"id":"p1","name":"p","type":"span","started_at":"2026-07-13T20:00:00.000Z","ended_at":"2026-07-13T20:00:00.500Z"}]}}`,
		"child starts before parent":      `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","started_at":"2026-07-13T20:00:00.000Z","ended_at":"2026-07-13T20:00:01.000Z","spans":[{"id":"p1","name":"p","type":"span","started_at":"2026-07-13T20:00:00.200Z","ended_at":"2026-07-13T20:00:00.500Z"},{"id":"c1","parent_id":"p1","name":"c","type":"span","started_at":"2026-07-13T20:00:00.100Z","ended_at":"2026-07-13T20:00:00.300Z"}]}}`,
		"child ends after parent":         `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","started_at":"2026-07-13T20:00:00.000Z","ended_at":"2026-07-13T20:00:01.000Z","spans":[{"id":"p1","name":"p","type":"span","started_at":"2026-07-13T20:00:00.100Z","ended_at":"2026-07-13T20:00:00.400Z"},{"id":"c1","parent_id":"p1","name":"c","type":"span","started_at":"2026-07-13T20:00:00.200Z","ended_at":"2026-07-13T20:00:00.600Z"}]}}`,
		"span starts before trace root":   `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","started_at":"2026-07-13T20:00:00.500Z","ended_at":"2026-07-13T20:00:01.000Z","spans":[{"id":"s1","name":"s","type":"span","started_at":"2026-07-13T20:00:00.100Z","ended_at":"2026-07-13T20:00:00.800Z"}]}}`,
		"span ends after trace root":      `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","started_at":"2026-07-13T20:00:00.000Z","ended_at":"2026-07-13T20:00:00.500Z","spans":[{"id":"s1","name":"s","type":"span","started_at":"2026-07-13T20:00:00.100Z","ended_at":"2026-07-13T20:00:00.800Z"}]}}`,
		"ttft exceeds duration_ms":        `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","started_at":"2026-07-13T20:00:00.000Z","ended_at":"2026-07-13T20:00:01.000Z","spans":[{"id":"g1","name":"g","type":"generation","started_at":"2026-07-13T20:00:00.000Z","ended_at":"2026-07-13T20:00:00.100Z","duration_ms":100,"time_to_first_token_ms":150}]}}`,
		"replayed tool unknown call_id":   `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"g1","name":"g","type":"generation","llm_input_messages":[{"role":"tool","tool_call_id":"call_missing","name":"fn","content":"ok","is_error":false}]}]}}`,
		"replayed tool name mismatch":     `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"g1","name":"g","type":"generation","llm_input_messages":[{"role":"assistant","content":"","tool_calls":[{"id":"c1","name":"get_weather","arguments":"{}"}]},{"role":"tool","tool_call_id":"c1","name":"other_fn","content":"ok","is_error":false}]}]}}`,
		"replayed tool is_error mismatch": `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"g1","name":"g1","type":"generation","llm_output_messages":[{"role":"assistant","content":"","tool_calls":[{"id":"c1","name":"lookup","arguments":"{}"}]}]},{"id":"t1","name":"lookup","type":"tool","tool_name":"lookup","tool_call_id":"c1","status":"ERROR","error":"boom"},{"id":"g2","name":"g2","type":"generation","llm_input_messages":[{"role":"assistant","content":"","tool_calls":[{"id":"c1","name":"lookup","arguments":"{}"}]},{"role":"tool","tool_call_id":"c1","name":"lookup","content":"boom","is_error":false}]}]}}`,
		"executed tool name mismatch":     `{"schema_version":1,"project_id":"12345678-1234-4234-8234-123456789012","trace":{"name":"a","spans":[{"id":"g1","name":"g1","type":"generation","llm_output_messages":[{"role":"assistant","content":"","tool_calls":[{"id":"c1","name":"lookup","arguments":"{}"}]}]},{"id":"t1","name":"wrong","type":"tool","tool_name":"wrong","tool_call_id":"c1"}]}}`,
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			doc, err := decodeJSONValue([]byte(raw))
			if err != nil {
				t.Fatal(err)
			}
			if errs := checkBehavioralInvariants(doc); len(errs) == 0 {
				t.Errorf("expected %s to fail behavioral invariants, but it passed", name)
			}
		})
	}
}
