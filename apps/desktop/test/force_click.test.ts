// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ForceClickRequest } from '../src/shared/force_click';
import { installForceClick, isForceClick, runForceClick } from '../src/renderer/src/lib/forceClick';

const run = promisify(execFile);
const tempRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createForceClickFixture() {
  const win = new Window();
  vi.stubGlobal('MouseEvent', win.MouseEvent);
  vi.stubGlobal('Text', win.Text);
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win));
  const doc = win.document;
  doc.body.innerHTML = `
    <button id="avatar" data-weq-force-click="profile">头像</button>
    <div id="msg" class="weq-message-selectable" data-message-id="m1">
      <span id="msg-text">你好世界</span>
    </div>
  `;
  const avatar = doc.getElementById('avatar')!;
  const msg = doc.getElementById('msg')!;
  let handler: ((request: ForceClickRequest) => boolean) | undefined;
  const stop = installForceClick(win as unknown as globalThis.Window, (cb) => {
    handler = cb;
    return () => {
      handler = undefined;
    };
  });

  const dispatchPointerDown = (x: number, y: number, target: Element = avatar) => {
    const event = new win.PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerType: 'mouse',
      button: 0,
      clientX: x,
      clientY: y,
    });
    target.dispatchEvent(event);
  };

  return {
    win,
    doc,
    avatar,
    msg,
    dispatchPointerDown,
    trigger: (request: Partial<ForceClickRequest> & { x: number; y: number }) =>
      handler?.({
        id: request.id ?? 1,
        x: request.x,
        y: request.y,
        deadline: request.deadline ?? Date.now() + 250,
      }) ?? false,
    cleanup: () => {
      stop();
      win.close();
    },
  };
}

describe('installForceClick', () => {
  it('容忍 12px 内微位移并拦截随后松手产生的普通 click，超阈位移则放弃', () => {
    const fixture = createForceClickFixture();
    try {
      const { win, doc, avatar, dispatchPointerDown, trigger } = fixture;
      let hitTarget: Element | undefined;
      let normalClicks = 0;

      (doc as unknown as { elementFromPoint: (x: number, y: number) => Element }).elementFromPoint =
        () => avatar;

      avatar.addEventListener('click', (event) => {
        if (
          runForceClick(event as unknown as Event, 'profile', (target) => {
            hitTarget = target;
            return true;
          })
        ) {
          expect(isForceClick(event as unknown as Event)).toBe(true);
          return;
        }
        normalClicks++;
      });

      dispatchPointerDown(100, 100);
      expect(trigger({ x: 108, y: 108 })).toBe(true);
      expect(hitTarget).toBe(avatar);

      // 松手后浏览器派发的真实 click 应被吞掉，避免重复触发普通点击。
      const trailing = new win.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        detail: 1,
      });
      Object.defineProperty(trailing, 'isTrusted', { value: true });
      avatar.dispatchEvent(trailing);
      expect(normalClicks).toBe(0);

      // 超过 12px 容差应放弃重按。
      dispatchPointerDown(100, 100);
      expect(trigger({ id: 2, x: 113, y: 100 })).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('pointercancel 或超时后拒绝认领重按', () => {
    const fixture = createForceClickFixture();
    try {
      const { win, doc, avatar, dispatchPointerDown, trigger } = fixture;
      (doc as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => avatar;
      avatar.addEventListener('click', (event) => {
        runForceClick(event as unknown as Event, 'profile', () => true);
      });

      dispatchPointerDown(50, 50);
      avatar.dispatchEvent(new win.PointerEvent('pointercancel', { bubbles: true }));
      expect(trigger({ x: 50, y: 50 })).toBe(false);

      dispatchPointerDown(50, 50);
      expect(trigger({ id: 2, x: 50, y: 50, deadline: Date.now() - 1 })).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('消息空白处支持重按，已有非折叠选区时保留原生查词与划选', () => {
    const fixture = createForceClickFixture();
    try {
      const { doc, msg, dispatchPointerDown, trigger } = fixture;
      let opened = 0;
      (doc as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => msg;
      msg.addEventListener('click', (event) => {
        runForceClick(event as unknown as Event, 'message', () => {
          opened++;
          return true;
        });
      });

      dispatchPointerDown(40, 40, msg);
      expect(trigger({ x: 40, y: 40 })).toBe(true);
      expect(opened).toBe(1);

      const textNode = doc.getElementById('msg-text')!.firstChild!;
      const range = doc.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 2);
      const selection = doc.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      dispatchPointerDown(40, 40, msg);
      expect(trigger({ id: 2, x: 40, y: 40 })).toBe(false);
      expect(opened).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });
});

describe.runIf(process.platform === 'darwin')('macOS 原生 force_click.m 位移与压力状态机', () => {
  it('覆盖微移抑制、二段过渡放宽、按下点锚定、越界恢复与松手回放', {
    timeout: 30_000,
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'weq-force-click-test-'));
    tempRoots.push(dir);

    const source = resolve(import.meta.dirname, '../src/main/macos/force_click.m');
    const headers = resolve(await realpath(process.execPath), '../../include/node');
    const harnessPath = join(dir, 'harness.m');
    const binPath = join(dir, 'harness');

    const harness = `
#import <AppKit/AppKit.h>
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

// 轻量 N-API 桩，供直接测真实 force_click.m 的 WeQForceClick 状态机而不依赖 Node 运行时。
#include <node_api.h>

static int g_notify_count = 0;
static double g_last_x = -1;
static double g_last_y = -1;
static uint32_t g_last_seq = 0;
static double g_double_pool[4];
static uint32_t g_uint_pool[4];
static int g_double_idx = 0;
static int g_uint_idx = 0;

napi_status napi_open_handle_scope(napi_env env, napi_handle_scope *result) {
  (void)env;
  g_double_idx = 0;
  g_uint_idx = 0;
  *result = (napi_handle_scope)1;
  return napi_ok;
}
napi_status napi_close_handle_scope(napi_env env, napi_handle_scope scope) {
  (void)env; (void)scope;
  return napi_ok;
}
napi_status napi_get_reference_value(napi_env env, napi_ref ref, napi_value *result) {
  (void)env; (void)ref;
  *result = (napi_value)1;
  return napi_ok;
}
napi_status napi_delete_reference(napi_env env, napi_ref ref) {
  (void)env; (void)ref;
  return napi_ok;
}
napi_status napi_get_undefined(napi_env env, napi_value *result) {
  (void)env;
  *result = (napi_value)2;
  return napi_ok;
}
napi_status napi_create_double(napi_env env, double value, napi_value *result) {
  (void)env;
  int idx = g_double_idx++;
  g_double_pool[idx] = value;
  *result = (napi_value)&g_double_pool[idx];
  return napi_ok;
}
napi_status napi_create_uint32(napi_env env, uint32_t value, napi_value *result) {
  (void)env;
  int idx = g_uint_idx++;
  g_uint_pool[idx] = value;
  *result = (napi_value)&g_uint_pool[idx];
  return napi_ok;
}
napi_status napi_call_function(napi_env env, napi_value recv, napi_value func,
                               size_t argc, const napi_value *argv, napi_value *result) {
  (void)env; (void)recv; (void)func; (void)result;
  assert(argc == 3);
  g_notify_count++;
  g_last_x = *(double *)argv[0];
  g_last_y = *(double *)argv[1];
  g_last_seq = *(uint32_t *)argv[2];
  return napi_ok;
}
napi_status napi_get_and_clear_last_exception(napi_env env, napi_value *result) {
  (void)env; (void)result;
  return napi_ok;
}
napi_status napi_get_cb_info(napi_env env, napi_callback_info cbinfo, size_t *argc,
                             napi_value *argv, napi_value *this_arg, void **data) {
  (void)env; (void)cbinfo; (void)argc; (void)argv; (void)this_arg; (void)data;
  return napi_ok;
}
napi_status napi_unwrap(napi_env env, napi_value js_object, void **result) {
  (void)env; (void)js_object; (void)result;
  return napi_ok;
}
napi_status napi_get_value_uint32(napi_env env, napi_value value, uint32_t *result) {
  (void)env; (void)value; (void)result;
  return napi_ok;
}
napi_status napi_get_value_bool(napi_env env, napi_value value, bool *result) {
  (void)env; (void)value; (void)result;
  return napi_ok;
}
napi_status napi_get_buffer_info(napi_env env, napi_value value, void **data, size_t *length) {
  (void)env; (void)value; (void)data; (void)length;
  return napi_ok;
}
napi_status napi_throw_type_error(napi_env env, const char *code, const char *msg) {
  (void)env; (void)code; (void)msg;
  return napi_ok;
}
napi_status napi_create_reference(napi_env env, napi_value value, uint32_t refcount, napi_ref *result) {
  (void)env; (void)value; (void)refcount; (void)result;
  return napi_ok;
}
napi_status napi_create_object(napi_env env, napi_value *result) {
  (void)env; (void)result;
  return napi_ok;
}
napi_status napi_wrap(napi_env env, napi_value js_object, void *native_object,
                      napi_finalize finalize_cb, void *finalize_hint, napi_ref *result) {
  (void)env; (void)js_object; (void)native_object; (void)finalize_cb; (void)finalize_hint; (void)result;
  return napi_ok;
}
napi_status napi_define_properties(napi_env env, napi_value object, size_t count,
                                   const napi_property_descriptor *properties) {
  (void)env; (void)object; (void)count; (void)properties;
  return napi_ok;
}
napi_status napi_create_function(napi_env env, const char *utf8name, size_t length,
                                 napi_callback cb, void *data, napi_value *result) {
  (void)env; (void)utf8name; (void)length; (void)cb; (void)data; (void)result;
  return napi_ok;
}
napi_status napi_set_named_property(napi_env env, napi_value object, const char *utf8name, napi_value value) {
  (void)env; (void)object; (void)utf8name; (void)value;
  return napi_ok;
}

#include ${JSON.stringify(source)}

@interface MockWindow : NSObject
@end
@implementation MockWindow
@end

@interface MockView : NSObject
@property(nonatomic, strong) MockWindow *mockWindow;
@property(nonatomic) NSRect bounds;
@end
@implementation MockView
- (NSWindow *)window { return (NSWindow *)self.mockWindow; }
- (BOOL)isFlipped { return NO; }
- (NSPoint)convertPoint:(NSPoint)point fromView:(NSView *)view {
  (void)view;
  return point;
}
@end

@interface MockEvent : NSObject
@property(nonatomic, strong) MockWindow *window;
@property(nonatomic) NSEventType type;
@property(nonatomic) NSPoint locationInWindow;
@property(nonatomic) NSEventModifierFlags modifierFlags;
@property(nonatomic) NSInteger stage;
@property(nonatomic) CGFloat stageTransition;
@end
@implementation MockEvent
+ (instancetype)make:(NSEventType)type window:(MockWindow *)win point:(NSPoint)pt {
  MockEvent *e = [MockEvent new];
  e.type = type;
  e.window = win;
  e.locationInWindow = pt;
  return e;
}
@end

@interface MockApp : NSObject
@property(nonatomic, weak) WeQForceClick *listener;
@property(nonatomic, strong) NSMutableArray<MockEvent *> *replayed;
@end
@implementation MockApp
- (instancetype)init {
  if ((self = [super init])) _replayed = [NSMutableArray array];
  return self;
}
- (void)sendEvent:(NSEvent *)event {
  // 真实回放会再次经过 local monitor，验证 self.replaying 防重入保护。
  assert([self.listener handle:event] == event);
  [self.replayed addObject:(MockEvent *)event];
}
@end

static void resetGlobals(MockApp *app) {
  g_notify_count = 0;
  g_last_x = -1;
  g_last_y = -1;
  g_last_seq = 0;
  [app.replayed removeAllObjects];
}

int main(void) {
  @autoreleasepool {
    MockApp *app = [MockApp new];
    NSApp = (NSApplication *)app;

    MockWindow *win = [MockWindow new];
    MockView *view = [MockView new];
    view.bounds = NSMakeRect(0, 0, 800, 600);
    view.mockWindow = win;

    WeQForceClick *fc = [WeQForceClick new];
    fc.view = (NSView *)view;
    fc.callback = (napi_ref)1;
    app.listener = fc;

    // 1. 刚按下 2pt 抖动（<= 3pt）：被抑制，二段重按命中按下起点 (100, 600 - 200 = 400)。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(100, 200)]] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(102, 200)]] == nil);
    MockEvent *p2 = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(104, 203)];
    p2.stage = 2;
    assert([fc handle:(NSEvent *)p2] == nil);
    assert(g_notify_count == 1);
    assert(fabs(g_last_x - 100.0) < 0.001 && fabs(g_last_y - 400.0) < 0.001);
    // 认领前后的松手前微抖都被吞掉。
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(106, 205)]] == nil);
    [fc finish:YES];
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(108, 206)]] == nil);
    assert([fc handle:(NSEvent *)p2] == nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseUp window:win point:NSMakePoint(108, 206)]] != nil);
    assert(!fc.consumed);

    // 2. 进入二段压力过渡态（stageTransition >= 0.05）后 9pt 滚偏（<= 12pt）：被抑制且成功触发，仍用按下起点。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(300, 150)]] != nil);
    MockEvent *p1 = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(300, 150)];
    p1.stage = 1;
    p1.stageTransition = 0.25;
    assert([fc handle:(NSEvent *)p1] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(309, 150)]] == nil);
    MockEvent *p2b = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(310, 152)];
    p2b.stage = 2;
    assert([fc handle:(NSEvent *)p2b] == nil);
    assert(g_notify_count == 1);
    assert(fabs(g_last_x - 300.0) < 0.001 && fabs(g_last_y - 450.0) < 0.001);
    // 松手早于 finish:YES 时应暂存并在 finish:YES 时回放，同时立刻清掉 consumed。
    MockEvent *upEarly = [MockEvent make:NSEventTypeLeftMouseUp window:win point:NSMakePoint(310, 152)];
    assert([fc handle:(NSEvent *)upEarly] == nil);
    [fc finish:YES];
    assert(app.replayed.count == 1 && app.replayed[0] == upEarly);
    assert(!fc.consumed);

    // 3. 普通轻按拖动 5pt（> 3pt 且 <= 8pt）：事件透传不卡手感；若随即加力到二段仍可触发。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(200, 200)]] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(205, 200)]] != nil);
    MockEvent *p2c = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(205, 200)];
    p2c.stage = 2;
    assert([fc handle:(NSEvent *)p2c] == nil);
    assert(g_notify_count == 1);
    // 页面拒绝认领（如命中可选文字保留查词）时应回放 pressure 事件。
    [fc finish:NO];
    assert(app.replayed.count == 1 && app.replayed[0] == p2c);
    assert(!fc.consumed);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseUp window:win point:NSMakePoint(205, 200)]] != nil);

    // 4. 普通拖动超出 8pt（即使再拖回起点）：彻底取消重按。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(100, 100)]] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(109, 100)]] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(100, 100)]] != nil);
    MockEvent *p2d = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(100, 100)];
    p2d.stage = 2;
    assert([fc handle:(NSEvent *)p2d] == (NSEvent *)p2d);
    assert(g_notify_count == 0);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseUp window:win point:NSMakePoint(100, 100)]] != nil);

    // 5. 深按过渡中途拖出 > 12pt：放行拖动并取消重按。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(100, 100)]] != nil);
    assert([fc handle:(NSEvent *)p1] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(113, 100)]] != nil);
    assert([fc handle:(NSEvent *)p2d] == (NSEvent *)p2d);
    assert(g_notify_count == 0);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseUp window:win point:NSMakePoint(113, 100)]] != nil);

    // 6. 带修饰键按下：不接管，拖动与压力均透传。
    resetGlobals(app);
    MockEvent *cmdDown = [MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(100, 100)];
    cmdDown.modifierFlags = NSEventModifierFlagCommand;
    assert([fc handle:(NSEvent *)cmdDown] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(101, 100)]] != nil);
    assert([fc handle:(NSEvent *)p2d] == (NSEvent *)p2d);
    assert(g_notify_count == 0);

    // 7. 按在 view.bounds 之外（如原生标题栏）：不拦截前 3pt 拖动，也不触发重按。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(100, 620)]] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(101, 620)]] != nil);
    MockEvent *p2Out = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(101, 620)];
    p2Out.stage = 2;
    assert([fc handle:(NSEvent *)p2Out] == (NSEvent *)p2Out);
    assert(g_notify_count == 0);

    // 8. 过渡态回落后（stageTransition < 0.15 或 stage == 0），恢复普通 8pt 拖动边界。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(100, 100)]] != nil);
    assert([fc handle:(NSEvent *)p1] != nil);
    MockEvent *p1Drop = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(102, 100)];
    p1Drop.stage = 1;
    p1Drop.stageTransition = 0.02;
    assert([fc handle:(NSEvent *)p1Drop] != nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDragged window:win point:NSMakePoint(109, 100)]] != nil);
    assert([fc handle:(NSEvent *)p2d] == (NSEvent *)p2d);
    assert(g_notify_count == 0);

    // 9. 早松手 + 页面拒认（finish:NO）：按顺序双回放 pressure 与 mouseUp。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(150, 150)]] != nil);
    MockEvent *p2Reject = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(152, 150)];
    p2Reject.stage = 2;
    assert([fc handle:(NSEvent *)p2Reject] == nil);
    MockEvent *upReject = [MockEvent make:NSEventTypeLeftMouseUp window:win point:NSMakePoint(152, 150)];
    assert([fc handle:(NSEvent *)upReject] == nil);
    [fc finish:NO];
    assert(app.replayed.count == 2 && app.replayed[0] == p2Reject && app.replayed[1] == upReject);
    assert(!fc.consumed);

    // 10. 上一次重按未回执就被新 LeftMouseDown 打断：自动 finish:NO 回放旧 pressure。
    resetGlobals(app);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(160, 160)]] != nil);
    MockEvent *p2Pending = [MockEvent make:NSEventTypePressure window:win point:NSMakePoint(161, 160)];
    p2Pending.stage = 2;
    assert([fc handle:(NSEvent *)p2Pending] == nil);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseDown window:win point:NSMakePoint(180, 180)]] != nil);
    assert(app.replayed.count == 1 && app.replayed[0] == p2Pending);
    assert([fc handle:(NSEvent *)[MockEvent make:NSEventTypeLeftMouseUp window:win point:NSMakePoint(180, 180)]] != nil);

    fc.callback = NULL;
    [fc stop];
  }
  return 0;
}
`;

    await writeFile(harnessPath, harness);
    await run('xcrun', [
      'clang',
      '-mmacosx-version-min=12.0',
      '-fobjc-arc',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-I',
      headers,
      '-framework',
      'AppKit',
      harnessPath,
      '-o',
      binPath,
    ]);
    await run(binPath);
  });
});
