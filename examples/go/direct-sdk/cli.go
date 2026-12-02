package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// chatTurn is one user message with the conversation before it.
type chatTurn struct {
	message  string
	history  []message
	threadID string
	userID   string
}

type runTurn func(ctx context.Context, turn chatTurn) (string, error)

func modelMessages(turn chatTurn) []message {
	return append(append([]message{}, turn.history...), message{Role: "user", Content: turn.message})
}

// runCLI answers the question passed as arguments, or starts an interactive
// prompt when there is none. Every turn of one run shares a thread ID.
func runCLI(ctx context.Context, run runTurn) error {
	threadID := newThreadID()
	userID := os.Getenv("LEMMA_USER_ID")
	var history []message

	ask := func(question string) (string, error) {
		answer, err := run(ctx, chatTurn{message: question, history: history, threadID: threadID, userID: userID})
		if err != nil {
			return "", err
		}
		history = append(history,
			message{Role: "user", Content: question},
			message{Role: "assistant", Content: answer},
		)
		return answer, nil
	}

	if oneShot := strings.TrimSpace(strings.Join(os.Args[1:], " ")); oneShot != "" {
		answer, err := ask(oneShot)
		if err != nil {
			return err
		}
		fmt.Println(answer)
		return nil
	}

	fmt.Printf("%s  thread=%s\nAsk a question about Lemma. Empty line or Ctrl+D to exit.\n\n", agentName, threadID)
	lines := bufio.NewScanner(os.Stdin)
	for {
		fmt.Print("> ")
		if !lines.Scan() {
			return lines.Err()
		}
		question := strings.TrimSpace(lines.Text())
		if question == "" {
			return nil
		}
		answer, err := ask(question)
		if err != nil {
			return err
		}
		fmt.Printf("\n%s\n\n", answer)
	}
}

// newThreadID returns a random UUID (version 4).
func newThreadID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// loadExampleEnv loads the nearest .env files: the example folder, then
// examples/.env. A variable already set in the environment wins.
func loadExampleEnv() {
	dir, err := os.Getwd()
	if err != nil {
		return
	}
	for i := 0; i < 6; i++ {
		applyEnvFile(filepath.Join(dir, ".env"))
		parent := filepath.Dir(dir)
		if parent == dir {
			return
		}
		dir = parent
	}
}

func applyEnvFile(path string) {
	contents, err := os.ReadFile(path)
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(contents), "\n") {
		line = strings.TrimSpace(line)
		key, value, found := strings.Cut(line, "=")
		if line == "" || strings.HasPrefix(line, "#") || !found {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.Trim(strings.TrimSpace(value), `'"`)
		if _, set := os.LookupEnv(key); key != "" && !set {
			os.Setenv(key, value)
		}
	}
}
