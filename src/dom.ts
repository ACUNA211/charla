// Tiny DOM helper: h('div.card', {onclick}, child, 'text')
type Attrs = Record<string, unknown>;
type Child = Node | string | number | null | undefined | false;

type TagOf<S extends string> = S extends `${infer T}.${string}` ? T : S;
type ElOf<S extends string> = TagOf<S> extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[TagOf<S>] : HTMLElement;

export function h<S extends string>(sel: S, attrs?: Attrs | Child, ...children: Child[]): ElOf<S> {
  const [tag, ...classes] = sel.split('.');
  const el = document.createElement(tag || 'div') as ElOf<S>;
  if (classes.length) el.className = classes.join(' ');
  if (attrs && typeof attrs === 'object' && !(attrs instanceof Node)) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
      else if (k === 'class') el.className += ` ${v}`;
      else if (k in el && k !== 'list') (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, String(v));
    }
  } else if (attrs !== undefined) {
    children.unshift(attrs as Child);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

export const app = () => document.getElementById('app')!;

export function mount(...nodes: Node[]) {
  app().replaceChildren(...nodes);
  window.scrollTo(0, 0);
}

/** A rate-limit banner shared by all views. */
export function showBreather(seconds: number) {
  let el = document.getElementById('breather');
  if (!seconds) {
    el?.remove();
    return;
  }
  if (!el) {
    el = h('div.breather', { id: 'breather', role: 'status' });
    document.body.append(el);
  }
  el.textContent = `Take a breather — back in a moment (${seconds}s)`;
}

export function toast(msg: string) {
  const el = h('div.toast', { role: 'alert' }, msg);
  document.body.append(el);
  setTimeout(() => el.remove(), 5000);
}
