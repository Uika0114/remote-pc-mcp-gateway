import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { namespaceTool, validateGitArgs, validateWorkspacePath } from "../gateway/policy.mjs";
import { createRecoveryTasks } from "../gateway/recovery.mjs";
import { createTaskJournal } from "../gateway/task-journal.mjs";

test("Policy enforces allowedRoots boundary and blocks mutating Git subcommands", () => {
  const roots = ["E:\\Projects\\Alpha", "D:\\Work\\Beta"];
  assert.equal(validateWorkspacePath("E:/Projects/Alpha/src", roots), "E:/Projects/Alpha/src");
  assert.throws(() => validateWorkspacePath("E:\\Projects\\AlphaEvil", roots), /outside/);
  assert.throws(() => validateWorkspacePath("E:\\Projects\\Alpha\\..\\Secret", roots), /outside/);
  assert.throws(() => validateWorkspacePath("C:\\Windows\\System32", roots), /outside/);

  assert.deepEqual(validateGitArgs(["--stat", "-n", "5"]), ["--stat", "-n", "5"]);
  assert.throws(() => validateGitArgs(["reset", "--hard"]), /blocked/);
  assert.throws(() => validateGitArgs(["push", "origin", "main"]), /blocked/);
  assert.throws(() => validateGitArgs(["status;whoami"]), /metacharacters/);

  const roFs = namespaceTool("fs", { name: "read_file_lines", description: "Read lines" });
  assert.equal(roFs.annotations.readOnlyHint, true);
  assert.equal(roFs.annotations.destructiveHint, false);

  const rwFs = namespaceTool("fs", { name: "write_file", description: "Write file" });
  assert.equal(rwFs.annotations.readOnlyHint, false);
  assert.equal(rwFs.annotations.destructiveHint, true);

  const roChrome = namespaceTool("chrome", { name: "take_snapshot", description: "Snapshot" });
  assert.equal(roChrome.annotations.readOnlyHint, true);
  assert.equal(roChrome.annotations.destructiveHint, false);

  const mutChrome = namespaceTool("chrome", { name: "close_page", description: "Close tab" });
  assert.equal(mutChrome.annotations.readOnlyHint, false);
  assert.equal(mutChrome.annotations.destructiveHint, true);
});

test("Recovery queue retries transient FS_RECOVERING disconnects and returns terminal result via wait", { timeout: 20000 }, async (t) => {
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-journal-"));
  let calls = 0;
  const recovery = createRecoveryTasks({
    journal: createTaskJournal(journalDir),
    waitMs: 150,
    retryBaseMs: 80,
    run: async () => {
      calls += 1;
      if (calls < 3) {
        await delay(100);
        throw new Error("FS_RECOVERING: upstream reconnecting");
      }
      return { content: [{ type: "text", text: "recovered-ok" }] };
    },
  });
  t.after(async () => {
    await recovery.close();
    fs.rmSync(journalDir, { recursive: true, force: true });
  });

  const first = await recovery.start("fs_read_text_file", { path: "demo.txt" }, "owner-1");
  const firstState = JSON.parse(first.content[0].text);
  assert.ok(firstState.task_id);

  let finalResult = first;
  for (let i = 0; i < 10; i += 1) {
    finalResult = await recovery.wait(firstState.task_id, "owner-1", 500);
    if (finalResult.content[0].text === "recovered-ok") break;
  }
  assert.equal(finalResult.content[0].text, "recovered-ok");
  assert.equal(calls, 3);
});
