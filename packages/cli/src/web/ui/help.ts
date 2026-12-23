import { el, iconButton } from './elements.js';

// Recompute the open panel only. A narrower window can reflow both the title and its help.
export function positionHelp() {
  const trigger = document.querySelector<HTMLButtonElement>('.help-trigger[aria-expanded=true]');
  const panel = trigger?.popoverTargetElement;
  if (!trigger || !(panel instanceof HTMLElement)) return;
  panel.style.maxHeight = '';
  const anchor = trigger.getBoundingClientRect();
  const gutter = 12;
  const above = anchor.top - gutter;
  const below = innerHeight - anchor.bottom - gutter;
  const upwards = panel.offsetHeight > below && above > below;
  panel.style.maxHeight = `${Math.max(above, below)}px`;
  const top = upwards ? anchor.top - panel.offsetHeight : anchor.bottom;
  const left = Math.max(gutter, anchor.left - 20);
  panel.style.top = `${scrollY + top}px`;
  panel.style.left = `min(${left}px, 100% - var(--tip-width) - ${gutter}px)`;
}

// A brief hover is enough to read the help. Click or tap to keep it open.
function helpButton(title: string, panel: HTMLElement) {
  panel.popover = 'auto';
  const trigger = iconButton(title, 'help', null);
  trigger.classList.add('help-trigger');
  trigger.removeAttribute('title');
  trigger.popoverTargetElement = panel;
  trigger.setAttribute('aria-controls', panel.id);
  trigger.setAttribute('aria-describedby', panel.id);
  trigger.setAttribute('aria-expanded', 'false');
  let pinned = false;
  let timer: number | undefined;

  function reveal() {
    clearTimeout(timer);
    if (!trigger.isConnected || panel.matches(':popover-open')) return;
    panel.showPopover();
    positionHelp();
  }

  function leave() {
    clearTimeout(timer);
    if (!pinned) {
      timer = window.setTimeout(() => {
        if (panel.isConnected) panel.hidePopover();
      }, 160);
    }
  }

  trigger.onpointerenter = event => {
    if (event.pointerType !== 'mouse') return;
    clearTimeout(timer);
    timer = window.setTimeout(reveal, 120);
  };
  trigger.onpointerleave = panel.onpointerleave = leave;
  panel.onpointerenter = () => clearTimeout(timer);
  trigger.onfocus = () => {
    if (trigger.matches(':focus-visible')) reveal();
  };
  trigger.onblur = leave;
  trigger.onkeydown = event => {
    if (event.key === 'Escape' || event.key === 'Tab') clearTimeout(timer);
    if (event.key === 'Tab') panel.hidePopover();
  };
  trigger.onclick = event => {
    event.preventDefault();
    if (pinned) return panel.hidePopover();
    reveal();
    pinned = true;
  };
  panel.onbeforetoggle = event => {
    const opened = event.newState === 'open';
    trigger.setAttribute('aria-expanded', String(opened));
    if (!opened) {
      clearTimeout(timer);
      pinned = false;
    }
  };
  return trigger;
}

export function help(title: string, id: string, tips: readonly (readonly [string, string])[]) {
  const panel = el('dl', 'inline-help');
  panel.id = `help-${id}`;
  for (const [term, description] of tips) {
    panel.append(el('dt', '', term), el('dd', '', description));
  }
  return el('span', 'help-anchor', helpButton(title, panel), panel);
}
