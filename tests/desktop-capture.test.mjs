import test from "node:test";
import assert from "node:assert/strict";
import { captureRequested, createDesktopCapture, screenshotCommand } from "../backend/desktop-capture.mjs";

test("a request for a named window cannot resolve to capturing the primary desktop", () => {
  assert.deepEqual(screenshotCommand("请截一下 VS Code 窗口"), { target: "window", window: "VS Code" });
  assert.deepEqual(screenshotCommand("截窗口 2"), { index: 2 });
  assert.deepEqual(screenshotCommand("帮我截主屏"), { target: "screen" });
  assert.deepEqual(screenshotCommand("帮我截一下屏发给我"), { target: "screen" });
  assert.equal(screenshotCommand("帮我截一下 Autoloop 截图"), null);
  assert.equal(screenshotCommand("截全屏上的一个弹窗"), null);
  assert.equal(captureRequested("截图工具怎么用"), false);
});

test("natural desktop screenshot requests are recognized without intercepting development tasks", () => {
  for (const text of ["帮我截图桌面", "截图 桌面", "截图一下当前桌面，发给我", "帮我截一下桌面"]) {
    assert.equal(captureRequested(text), true, text);
    assert.deepEqual(screenshotCommand(text), { target: "screen" }, text);
  }
  for (const text of ["截图桌面的功能怎么实现", "给项目加截图桌面的功能", "给 Autoloop 增加截图功能"]) {
    assert.equal(captureRequested(text), false, text);
    assert.equal(screenshotCommand(text), null, text);
  }
});

test("natural named application requests only resolve to the requested window", () => {
  for (const [text, window] of [
    ["帮我截下「Visual Studio Code」的应用窗口，发给我", "Visual Studio Code"],
    ["截图 微信窗口", "微信"],
  ]) {
    assert.equal(captureRequested(text), true, text);
    assert.deepEqual(screenshotCommand(text), { target: "window", window }, text);
  }
  for (const text of ["截下autoloop应用", "截一下 Autoloop 应用", "给 Autoloop 截图", "截下 Autoloop 当前页面", "截 Autoloop 窗口"]) {
    assert.equal(captureRequested(text), true, text);
    assert.deepEqual(screenshotCommand(text), { target: "page" }, text);
  }
  assert.equal(captureRequested("给 Autoloop 增加截图"), false);
  assert.equal(captureRequested("给项目加截图"), false);
});

test("window capture rechecks the selected window and primary screen capture honors display ID", async () => {
  const picture = bytes => ({ isEmpty: () => false, toJPEG: () => Buffer.from(bytes) });
  let windows = [
    { id: "window:1:0", name: "Autoloop", thumbnail: picture("target") },
    { id: "window:2:0", name: "Autoloop Settings", thumbnail: picture("other") },
  ];
  const capturer = createDesktopCapture({
    desktopCapturer: { getSources: async ({ types }) => types[0] === "window" ? windows : [
      { display_id: "2", thumbnail: picture("second") },
      { display_id: "1", thumbnail: picture("primary") },
    ] },
    screen: { getPrimaryDisplay: () => ({ id: 1 }) },
  });
  const [selection] = await capturer.windows("Autoloop");
  assert.deepEqual(selection, { id: "window:1:0", name: "Autoloop" });
  assert.equal((await capturer.window(selection)).toString(), "target");
  windows = [{ ...windows[0], name: "Renamed" }];
  await assert.rejects(capturer.window(selection), /无法截图/);
  assert.equal((await capturer.primary()).toString(), "primary");
});
