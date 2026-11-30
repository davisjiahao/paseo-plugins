import assert from "node:assert/strict";
import { describe, it } from "node:test";
// 导入移动端紧凑布局与触控尺寸纯函数，验证移动端（compact）与桌面端样式分支回归；业务背景：插件移动端展示优化；影响范围：仅测试文件
import {
  MOBILE_MIN_TOUCH_TARGET,
  getOptionPickerMetrics,
  getTimelineNoticeMetrics,
} from "../client/layout-metrics";

describe("mobile compact layout metrics", () => {
  it("enforces >=44px touch targets and compact spacing for OptionPicker when compact is true", () => {
    // 校验 compact=true 时选择器触发器与列表行满足 >=44px 触控热区要求；影响范围：OptionPicker 移动端布局回归测试
    const compact = getOptionPickerMetrics(true);
    assert.equal(compact.triggerMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok((compact.triggerMinHeight ?? 0) >= 44);
    assert.equal(compact.rowMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok((compact.rowMinHeight ?? 0) >= 44);
    assert.ok(compact.triggerPaddingVertical >= 10);
    assert.ok(compact.triggerHitSlop > 0);
    assert.equal(compact.triggerMaxWidth, 185);
    assert.equal(compact.contentPadding, 12);

    // 校验 compact=false 时保留桌面端原有紧凑参数；影响范围：OptionPicker 桌面端兼容性回归测试
    const desktop = getOptionPickerMetrics(false);
    assert.equal(desktop.triggerMinHeight, undefined);
    assert.equal(desktop.rowMinHeight, undefined);
    assert.equal(desktop.triggerPaddingVertical, 6);
    assert.equal(desktop.triggerHitSlop, 0);
    assert.equal(desktop.triggerMaxWidth, 290);
    assert.equal(desktop.contentPadding, 16);
  });

  it("enforces >=44px touch targets for HandoffNoticeRow links and HandoffOpenScreen when compact is true", () => {
    // 校验 compact=true 时时间线按钮与 HandoffOpenScreen 主按钮满足 >=44px 触控热区及紧凑内边距；影响范围：HandoffNoticeRow 与 HandoffOpenScreen 移动端回归测试
    const compact = getTimelineNoticeMetrics(true);
    assert.equal(compact.linkButtonMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok((compact.linkButtonMinHeight ?? 0) >= 44);
    assert.ok(compact.linkButtonPaddingVertical >= 10);
    assert.ok(compact.linkButtonPaddingHorizontal >= 12);
    assert.ok(compact.linkButtonHitSlop > 0);
    assert.equal(compact.openScreenPadding, 16);
    assert.equal(compact.openScreenActionMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok(compact.openScreenActionPaddingVertical >= 10);

    // 校验 compact=false 时保留桌面端原有样式参数；影响范围：时间线与跳转页桌面端回归测试
    const desktop = getTimelineNoticeMetrics(false);
    assert.equal(desktop.linkButtonMinHeight, undefined);
    assert.equal(desktop.linkButtonPaddingVertical, 4);
    assert.equal(desktop.linkButtonPaddingHorizontal, 8);
    assert.equal(desktop.linkButtonHitSlop, 0);
    assert.equal(desktop.openScreenPadding, 24);
    assert.equal(desktop.openScreenActionMinHeight, undefined);
    assert.equal(desktop.openScreenActionPaddingVertical, 8);
  });
});
