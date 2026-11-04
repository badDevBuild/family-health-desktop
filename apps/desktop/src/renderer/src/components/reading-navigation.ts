/** 只滚动内容区，避免页内跳转把桌面导航栏一起移出窗口。 */
export function scrollToReadingSection(id: string) {
  const section = document.getElementById(id);
  if (!section) return;
  section.focus({ preventScroll: true });
  const viewport = section.closest<HTMLElement>('.content-area');
  if (!viewport) { section.scrollIntoView({ block: 'start' }); return; }
  const tabs = viewport.querySelector<HTMLElement>('.member-tabs');
  const inset = tabs && getComputedStyle(tabs).position === 'sticky' ? tabs.getBoundingClientRect().height : 0;
  const bounds = viewport.getBoundingClientRect();
  const scale = viewport.offsetWidth ? bounds.width / viewport.offsetWidth : 1;
  viewport.scrollTo({ top: viewport.scrollTop + (section.getBoundingClientRect().top - bounds.top - inset) / scale - 16 });
}
