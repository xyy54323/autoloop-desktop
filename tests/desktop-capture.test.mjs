import test from "node:test";
import assert from "node:assert/strict";
import { captureRequested, createDesktopCapture, screenshotCommand } from "../backend/desktop-capture.mjs";

test("a request for a named window cannot resolve to capturing the primary desktop", () => {
  assert.deepEqual(screenshotCommand("请截一下 Autoloop 窗口"), { target: "window", window: "Autoloop" });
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
