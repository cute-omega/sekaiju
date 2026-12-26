import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");
const [toolsDocs, toolsDocsZh, securityDocs, securityDocsZh, workerReadme] =
  await Promise.all([
    read("../../../docs/spec/03-runtime/03-tools-and-permissions.md"),
    read("../../../docs/zh-CN/spec/03-runtime/03-tools-and-permissions.md"),
    read("../../../docs/spec/05-security/01-security.md"),
    read("../../../docs/zh-CN/spec/05-security/01-security.md"),
    read("../../../workers/web-access-relay/README.md"),
  ]);

test("tools docs describe live screen view and the action overlay in both locales", () => {
  for (const docs of [toolsDocs, toolsDocsZh]) {
    assert.match(docs, /computerUse\.liveView/);
    assert.match(docs, /live\.subscribe/);
    assert.match(docs, /200 KiB/);
    assert.match(docs, /computerUse\.overlay/);
    assert.match(docs, /800/);
    assert.match(docs, /Alt-Tab/);
  }
  assert.match(toolsDocs, /Live screen view/);
  assert.match(toolsDocs, /Action overlay/);
  assert.match(toolsDocs, /click-through BrowserWindow/);
  assert.match(toolsDocsZh, /实时画面/);
  assert.match(toolsDocsZh, /动作标注层/);
  assert.match(toolsDocsZh, /点击穿透/);
});

test("security docs classify live screen frames as sensitive and scoped", () => {
  for (const docs of [securityDocs, securityDocsZh]) {
    assert.match(docs, /liveView/);
    assert.match(docs, /live\.subscribe/);
    assert.match(docs, /computerUse\.enabled/);
    assert.match(docs, /Alt-Tab/);
  }
  assert.match(securityDocs, /Live screen view and overlay data/);
  assert.match(securityDocs, /sensitive/);
  assert.match(securityDocsZh, /实时画面与标注层数据/);
  assert.match(securityDocsZh, /敏感/);
  assert.match(workerReadme, /live\.frame/);
  assert.match(workerReadme, /live\.annotate/);
  assert.match(workerReadme, /sensitive/);
});
