/**
 * 轻量活动弹窗栈（P4 末尾审 R2）：
 * 多个普通模态弹窗叠层并存时，仅栈顶活动弹窗响应 Escape 与 Tab 焦点循环，
 * 避免一次 Escape 连关多层或下层弹窗把焦点抢走。
 */
const activeModalStack: string[] = [];

export function pushModal(id: string): void {
  const idx = activeModalStack.indexOf(id);
  if (idx !== -1) {
    activeModalStack.splice(idx, 1);
  }
  activeModalStack.push(id);
}

export function removeModal(id: string): void {
  const idx = activeModalStack.indexOf(id);
  if (idx !== -1) {
    activeModalStack.splice(idx, 1);
  }
}

export function isTopModal(id: string): boolean {
  return activeModalStack.length > 0 && activeModalStack[activeModalStack.length - 1] === id;
}

export function getActiveModalStackSnapshot(): readonly string[] {
  return [...activeModalStack];
}

export function resetModalStackForTest(): void {
  activeModalStack.length = 0;
}
