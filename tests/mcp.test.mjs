// MCP 서버를 실제로 띄워 initialize·tools/list·읽기 도구를 확인한다. 가짜 nworks(JS)를 NWORKS_BIN 으로 준다.
// 실행: node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "mcp", "server.mjs");

// 가짜 nworks: 받은 인자를 기록하고 명령별로 nworks 1.3.1 과 같은 모양의 JSON 을 낸다.
const FAKE = `
import fs from "node:fs"; import path from "node:path";
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + "\\n");
const k = a.slice(0, 2).join(" ");
const val = (f) => a[a.indexOf(f) + 1];
if (k === "mail list") console.log(JSON.stringify({ mails: [{ mailId: 1, subject: "회의 안내" }], count: 1 }, null, 2));
else if (k === "drive download") {
  const p = path.join(val("--out"), "보고서 초안.hwpx");
  fs.writeFileSync(p, "NEW");
  console.log(JSON.stringify({ success: true, fileName: "보고서 초안.hwpx", path: p, size: 3 }));
} else if (k === "mail read") {
  console.error(JSON.stringify({ success: false, error: { code: "AUTH", message: "401 Unauthorized" } }));
  process.exitCode = 1;
} else console.log(JSON.stringify({ ok: true }));
`;

function session(env) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  let buf = "";
  const waiters = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      assert.match(line, /^[\x00-\x7f]*$/, "stdout 은 ASCII JSON 이어야 함");
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  });
  let n = 0;
  return {
    call(method, params) {
      const id = ++n;
      return new Promise((res) => {
        waiters.set(id, res);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    note(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    },
    close() {
      child.stdin.end();
      return new Promise((res) => child.on("close", res));
    },
  };
}

test("initialize·tools/list·읽기 도구", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jaix-works-test-"));
  const fake = path.join(dir, "fake-nworks.mjs");
  const log = path.join(dir, "calls.log");
  const out = path.join(dir, "받은 파일");
  fs.writeFileSync(fake, FAKE);
  const s = session({ NWORKS_BIN: fake, FAKE_LOG: log });
  try {
    const init = await s.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "jaix-works");
    const init2 = await s.call("initialize", { protocolVersion: "1999-01-01" });
    assert.equal(init2.result.protocolVersion, "2025-06-18");
    s.note("notifications/initialized");
    assert.deepEqual((await s.call("ping")).result, {});

    const list = await s.call("tools/list");
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["works_calendar_list", "works_drive_list", "works_sharedrive_list", "works_drive_download", "works_mail_list", "works_mail_read"]);
    assert.ok(names.every((n) => !/upload|create|update|delete|send/.test(n)), "쓰기 도구 없음");
    assert.ok(JSON.stringify(list.result).length < 6000, "도구 목록이 작아야 함");

    const mails = await s.call("tools/call", { name: "works_mail_list", arguments: { unread: true, count: 5 } });
    assert.equal(mails.result.isError, undefined);
    assert.equal(JSON.parse(mails.result.content[0].text).mails[0].subject, "회의 안내");

    const cal = await s.call("tools/call", { name: "works_calendar_list", arguments: { from: "2026-12-16" } });
    assert.equal(cal.result.isError, undefined);

    // 같은 이름 파일이 있으면 덮어쓰지 않는다
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, "보고서 초안.hwpx"), "OLD");
    const dl = await s.call("tools/call", { name: "works_drive_download", arguments: { file_id: "abc-123", out_dir: out } });
    assert.equal(dl.result.isError, undefined, dl.result.content[0].text);
    const got = JSON.parse(dl.result.content[0].text);
    assert.equal(path.basename(got.path), "보고서 초안 (1).hwpx");
    assert.equal(fs.readFileSync(path.join(out, "보고서 초안.hwpx"), "utf8"), "OLD");
    assert.equal(fs.readFileSync(got.path, "utf8"), "NEW");

    const bad = await s.call("tools/call", { name: "works_drive_list", arguments: { folder: "x\" & del *" } });
    assert.equal(bad.result.isError, true);

    const auth = await s.call("tools/call", { name: "works_mail_read", arguments: { id: "42" } });
    assert.equal(auth.result.isError, true);
    assert.match(auth.result.content[0].text, /jaix works login/);

    assert.equal((await s.call("nope/x")).error.code, -32601);

    const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(calls[0], ["mail", "list", "--unread", "--count", "5", "--json"]);
    assert.deepEqual(calls[1], ["calendar", "list", "--from", "2026-12-16T00:00:00+09:00", "--until", "2026-12-16T23:59:59+09:00", "--json"]);
    assert.ok(calls.every((c) => !c.includes("--user")), "항상 본인 계정(--user 안 넘김)");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("nworks 가 없으면 도구만 오류, 서버는 산다", async () => {
  const s = session({ NWORKS_BIN: "", PATH: "/nonexistent", HOME: os.tmpdir(), USERPROFILE: os.tmpdir(), LOCALAPPDATA: os.tmpdir(), JAIX_DATA: os.tmpdir() });
  try {
    await s.call("initialize", { protocolVersion: "2025-06-18" });
    const r = await s.call("tools/call", { name: "works_mail_list", arguments: {} });
    // /opt/homebrew/bin 등에 진짜 nworks 가 있는 기계면 건너뛴다
    if (r.result.isError) assert.match(r.result.content[0].text, /nworks/);
    assert.equal((await s.call("ping")).result.constructor, Object);
  } finally {
    await s.close();
  }
});

// Windows: npm 의 nworks.cmd. 옆에 진입점(../nworks/dist/index.js)이 있으면 node 로 직접, 없으면 cmd.exe 경유.
test("Windows nworks.cmd (한글·공백 경로)", { skip: process.platform !== "win32" }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "웍스 시험 "));
  try {
    for (const withEntry of [true, false]) {
      const root = path.join(base, withEntry ? "entry" : "shim");
      const bin = path.join(root, "node_modules", ".bin");
      fs.mkdirSync(bin, { recursive: true });
      const log = path.join(root, "calls.log");
      let js = path.join(root, "fake.mjs");
      if (withEntry) {
        js = path.join(root, "node_modules", "nworks", "dist", "index.js");
        fs.mkdirSync(path.dirname(js), { recursive: true });
        fs.writeFileSync(path.join(root, "node_modules", "nworks", "package.json"), '{"type":"module"}');
      }
      fs.writeFileSync(js, FAKE);
      // 진입점이 있는 경우엔 .cmd 가 쓰이면 안 되므로 일부러 실패하는 .cmd 를 둔다.
      // 없는 경우는 npm 처럼 %~dp0 상대경로로(cmd 는 .cmd 파일을 OEM 코드페이지로 읽어 한글 리터럴이 깨진다).
      fs.writeFileSync(path.join(bin, "nworks.cmd"), withEntry ? "@exit /b 9\r\n" : `@"${process.execPath}" "%~dp0..\\..\\fake.mjs" %*\r\n`);
      const s = session({ NWORKS_BIN: "", PATH: `${bin};${process.env.PATH}`, FAKE_LOG: log });
      try {
        await s.call("initialize", { protocolVersion: "2025-06-18" });
        const r = await s.call("tools/call", { name: "works_mail_list", arguments: { count: 3 } });
        assert.equal(r.result.isError, undefined, `${withEntry ? "entry" : "shim"}: ${r.result.content[0].text}`);
        assert.equal(JSON.parse(r.result.content[0].text).count, 1);
      } finally {
        await s.close();
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
