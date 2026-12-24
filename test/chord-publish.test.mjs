import test from "node:test";
import assert from "node:assert/strict";
import { publish } from "../docs/js/chord-publish.mjs";

const config = { version: 2, type: "note-aligned", pages: { 1: [{ noteIdx: 3, chord: "F♯m" }] } };
const snapshot = { filename: "032_Satu, Dua.chord.json", config, base: null, isCurrent: () => true };
const missing = () => new Response(null, { status: 404 });

test("create only in the chord directory on main, preserving UTF-8 and omitting SHA", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return options.method === "GET" ? missing() : Response.json({ commit: { sha: "abc" } });
  });
  assert.equal(await publish(snapshot, "example"), "abc");
  assert.equal(calls.length, 2);
  const path = "https://api.github.com/repos/gyspnk/gyschordweb/contents/docs/assets/chord/032_Satu%2C%20Dua.chord.json";
  assert.equal(calls[0].url, path + "?ref=main");
  assert.equal(calls[1].url, path);
  assert.equal(calls[1].options.method, "PUT");
  const data = JSON.parse(calls[1].options.body);
  assert.equal(data.branch, "main");
  assert.equal(data.sha, undefined);
  assert.deepEqual(JSON.parse(Buffer.from(data.content, "base64")), config);
  for (const { options } of calls) {
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
  }
});

test("reject unknown source files and names that escape the chord directory", async t => {
  const fetch = t.mock.method(globalThis, "fetch", missing);
  for (const change of [{ base: undefined }, { filename: "032_../../other.chord.json" }, { filename: "032_x.js" }]) {
    await assert.rejects(publish({ ...snapshot, ...change }, "example"), /belum terverifikasi/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("no PUT after switching songs or when the original file disappears", async t => {
  const fetch = t.mock.method(globalThis, "fetch", missing);
  await assert.rejects(publish({ ...snapshot, isCurrent: () => false }, "example"), /berubah/);
  await assert.rejects(publish({ ...snapshot, base: config }, "example"), /berbeda/);
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[1].method), ["GET", "GET"]);
});

test("do not automatically retry conflicts, authentication or authorization failures", async t => {
  let status;
  const fetch = t.mock.method(globalThis, "fetch", async (_, { method }) =>
    status === 409 && method === "GET" ? missing() : new Response(null, { status }));
  for (const [code, message] of [[401, /Token ditolak/], [403, /Akses ditolak/], [409, /menolak perubahan/]]) {
    status = code;
    await assert.rejects(publish(snapshot, "example"), message);
  }
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[1].method), ["GET", "GET", "GET", "PUT"]);
});
