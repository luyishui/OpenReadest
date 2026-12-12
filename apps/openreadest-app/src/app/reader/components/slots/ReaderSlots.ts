/**
 * Wave 1-2 UI 扩展槽注册表。
 *
 * 目的：后续功能包在各自独立文件中实现组件并注册到对应槽位，Wave 3 总装时
 * 只需在枢纽文件渲染 `<UiSlotOutlet id='...' />`，避免 Wave 1-2 并发修改
 * Providers.tsx、SettingsDialog.tsx、AnnotationTools.tsx 等热点文件。
 *
 * 约束：
 * - 仅注册客户端组件/渲染函数；SSR 阶段注册表应为空并渲染 null。
 * - 不在此文件写任何业务逻辑，也不引入 AI/词典/写作台/手写/iCloud 等 Out of Scope 能力。
 */

import { createElement, Fragment } from 'react';
import type { ReactNode } from 'react';

export type UiSlotId =
  | 'providers.global-overlays'
  | 'settings.extra-panels'
  | 'annotator.extra-tools'
  | 'reader.tts-overlay'
  | 'reader.pdf-overlay'
  | 'reader.parallel-view-overlay';

/** 渲染函数而非组件类型，避免各功能包为槽位强行统一 props。 */
export type UiSlotRenderer = () => ReactNode;

const EMPTY_RENDERERS: readonly UiSlotRenderer[] = [];
const slotRegistry = new Map<UiSlotId, UiSlotRenderer[]>();

/** 注册一个槽位渲染函数；返回注销函数，便于组件卸载时清理。 */
export function registerUiSlot(id: UiSlotId, render: UiSlotRenderer): () => void {
  const renderers = slotRegistry.get(id) ?? [];
  renderers.push(render);
  slotRegistry.set(id, renderers);
  return () => {
    const current = slotRegistry.get(id);
    if (!current) return;
    const index = current.indexOf(render);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) slotRegistry.delete(id);
  };
}

/** 读取槽位当前渲染函数；无注册时返回共享空数组。 */
export function getUiSlotRenderers(id: UiSlotId): readonly UiSlotRenderer[] {
  return slotRegistry.get(id) ?? EMPTY_RENDERERS;
}

/** 清理槽位；缺省清空全部，供测试或热更新使用。 */
export function clearUiSlots(id?: UiSlotId): void {
  if (id === undefined) {
    slotRegistry.clear();
  } else {
    slotRegistry.delete(id);
  }
}

/** 槽位出口：无注册时返回 null；Wave 3 在枢纽文件中按需渲染。 */
export function UiSlotOutlet({ id }: { id: UiSlotId }): ReactNode {
  const renderers = getUiSlotRenderers(id);
  if (renderers.length === 0) return null;
  return createElement(
    Fragment,
    null,
    renderers.map((render, index) => createElement(Fragment, { key: index }, render())),
  );
}
