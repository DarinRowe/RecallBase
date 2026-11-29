import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

test("search refresh adds local sessions to a migrated archive and preserves its evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "rb-migration-"));
  const a = join(dir, "A");
  const b = join(dir, "B");
  const database = (home: string) => join(home, ".recallbase", "recallbase.sqlite");
  function session(home: string, id: string, text: string) {
    const path = join(home, ".codex", "sessions", id + ".jsonl");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ sessionId: id, type: "message", payload: { role: "user", text } }));
    return path;
  }
  function rb(home: string, ...args: string[]) {
    const result = Bun.spawnSync([process.execPath, resolve("apps/cli/src/cli.ts"), ...args], {
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH }
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  }
  try {
    session(a, "one", "archivedfirst");
    session(a, "two", "archivedsecond");
    rb(a, "import", "--source", "codex");
    const original = new Database(database(a));
    // Current Codex files omit raw evidence. Model a historical archive with both link types.
    original.run("INSERT INTO raw_evidence VALUES (?, ?, ?, ?, ?, ?, ?)", ["raw-old", "codex", "fixture:old", "hash", "old", "{}", "2026-01-01"]);
    original.run("UPDATE conversations SET raw_evidence_refs_json = ?", ['["raw-old"]']);
    original.run("UPDATE messages SET raw_evidence_id = 'raw-old'");
    original.close();
    mkdirSync(dirname(database(b)), { recursive: true });
    copyFileSync(database(a), database(b));
    const local = session(b, "three", "localarrival");
    utimesSync(local, 1000000000, 1000000000);
    expect(rb(b, "search", "localarrival")).toContain("localarrival");
    const archive = new Database(database(b));
    try {
      expect(archive.query(`SELECT c.upstream_id, m.text FROM conversations c
        JOIN messages m ON m.conversation_id = c.id
        JOIN raw_evidence r ON r.id = m.raw_evidence_id AND r.id = json_extract(c.raw_evidence_refs_json, '$[0]')
        ORDER BY c.upstream_id`).values()).toEqual([["one", "archivedfirst"], ["two", "archivedsecond"]]);
    } finally {
      archive.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
