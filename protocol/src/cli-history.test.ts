import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline/promises";
import { CommandHistory, HISTORY_FILE, HISTORY_MARKER } from "./cli";

const tmp = () => mkdtempSync(join(tmpdir(), "fh-history-"));

/** A real readline in terminal mode — the mode that adds every entered line to history. */
function terminalReadline(history: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const rl = createInterface({ input, output, terminal: true, history, historySize: 500 });
  const answer = async (prompt: string, typed: string) => {
    const p = rl.question(prompt);
    input.write(`${typed}\r`);
    return p;
  };
  return { rl, answer };
}

test("⭐ a prompt answer — a hidden password included — never reaches the history file", async () => {
  const dir = tmp();
  const history = new CommandHistory(dir);
  const { rl, answer } = terminalReadline(history.forReadline());

  history.resetReadline(rl);
  history.record(await answer("fh-toolkit> ", "init"));
  // What `init` asks inside the session goes through the same readline.
  await answer("  root@pam password (not shown as you type): ", "SECRET-root-pw");
  await answer("Proxmox token secret: ", "SECRET-token");
  // Readline itself DID keep them: this is the behaviour being worked around.
  assert.ok((rl as unknown as { history: string[] }).history.includes("SECRET-root-pw"));

  history.resetReadline(rl);
  assert.deepEqual((rl as unknown as { history: string[] }).history, ["init"], "↑ recalls commands only");
  history.record(await answer("fh-toolkit> ", "doctor"));
  rl.close();

  const text = readFileSync(join(dir, HISTORY_FILE), "utf8");
  assert.equal(text, `${HISTORY_MARKER}\ninit\ndoctor\n`);
  assert.doesNotMatch(text, /SECRET/);
  assert.equal(statSync(join(dir, HISTORY_FILE)).mode & 0o777, 0o600);
});

test("⭐ a history file from before the fix is deleted unread: it may hold passwords", () => {
  const dir = tmp();
  writeFileSync(join(dir, HISTORY_FILE), "init\nhunter2\ndoctor\n");
  const history = new CommandHistory(dir);
  assert.deepEqual(history.forReadline(), []);
  assert.equal(existsSync(join(dir, HISTORY_FILE)), false);
});

test("a current file is read back newest-first; blanks and an immediate repeat are not kept", () => {
  const dir = tmp();
  const first = new CommandHistory(dir);
  for (const line of ["inventory", "", "   ", "doctor", "doctor", "sign --stdout"]) first.record(line);
  const again = new CommandHistory(dir);
  assert.deepEqual(again.forReadline(), ["sign --stdout", "doctor", "inventory"]);
});
