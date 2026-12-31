import { useLayoutEffect, useRef, useState } from 'react';

// Prepending history preserves the message objects, but not their indexes.
// A late diff replaces an object, so prefer its durable ID when available.
const localKeys = new WeakMap();
let nextKey = 0;
export function chatRowKey(message) {
  if (message.id != null) return `id:${message.id}`;
  if (!localKeys.has(message)) localKeys.set(message, ++nextKey);
  return localKeys.get(message);
}

// Measure in scroll-content coordinates: moving the dock or scrolling the
// viewport changes neither the row's position nor the layout delta we apply.
function measure(el, node) {
  const view = el.getBoundingClientRect(), box = node.getBoundingClientRect();
  // Rects include CSS zoom, but scrollTop uses layout pixels. Older browsers
  // expose the UI scale only through the root zoom set by setUiScale.
  const zoom = el.currentCSSZoom || Number(el.ownerDocument?.documentElement.style.zoom) || 1;
  const y = (box.top - view.top) / zoom + el.scrollTop;
  return { node, y, visible: box.bottom > view.top && box.top < view.bottom };
}

function readingAnchor(el, log) {
  const rows = log.children;
  const top = el.getBoundingClientRect().top;
  // A page replaces the paging control and resume note. Anchor a real turn.
  let lo = log.firstElementChild?.classList.contains('chat-older') ? 2 : 0, hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const row = rows[lo];
  if (!row) return null;
  // A live activity feed can grow above the reply inside the same row.
  const anchor = measure(el, row);
  if (anchor.y >= el.scrollTop) return anchor;
  const bubble = row.querySelector(':scope > .bubble');
  const text = bubble && measure(el, bubble);
  return text?.visible ? text : anchor;
}

export function useChatScroll({ scope, messages, busy, liveAct, liveDiff, liveTurn, loadOlder }) {
  const scrollRef = useRef(null);
  const logRef = useRef(null);
  const position = useRef({ pinned: true, top: 0, hidden: false, lastScroll: 0 });
  const page = useRef(null);
  const [away, setAway] = useState(false);

  function latest() {
    const el = scrollRef.current;
    const pos = position.current;
    page.current = null;
    pos.anchor = null;
    pos.pinned = true;
    pos.hidden = !el?.clientHeight;
    if (!pos.hidden) {
      el.scrollTop = el.scrollHeight;
      pos.top = pos.lastScroll = el.scrollTop;
    }
    setAway(false);
  }

  // Only a transcript without a measurable turn needs the height fallback.
  function beforeOlder() {
    const initial = scrollRef.current.scrollHeight;
    return () => {
      if (position.current.pinned) return;
      const el = scrollRef.current;
      page.current = { note: messages[0], height: el.clientHeight ? el.scrollHeight : initial };
    };
  }

  function keepReading(el, pos) {
    const log = logRef.current;
    const top = el.scrollTop;
    const held = pos.anchor && log.contains(pos.anchor.node) && measure(el, pos.anchor.node);
    let shift = held ? held.y - pos.anchor.y : 0;
    if (page.current?.ready) {
      if (!held) shift = el.scrollHeight - page.current.height;
      page.current = null;
    }
    // Neither a detached dock nor a browser clamp is a user scroll. Otherwise
    // add only the layout shift to the user's *current* (possibly newer) top.
    const restore = pos.hidden || (top < pos.top && el.scrollHeight - el.clientHeight - top <= 1);
    if (restore || shift) {
      el.scrollTop = (restore ? pos.top : top) + shift;
      const applied = el.scrollTop - top;
      pos.top = restore ? el.scrollTop : pos.top + applied;
      pos.lastScroll = restore ? el.scrollTop : pos.lastScroll + applied;
      pos.hidden = false;
    }
    if (!held?.visible || restore || shift || el.scrollTop !== pos.top) pos.anchor = readingAnchor(el, log);
  }

  function track(event) {
    const el = scrollRef.current;
    const pos = position.current;
    if (!el?.clientHeight) { pos.hidden = true; return; }
    if (pos.pinned && pos.hidden) return latest();
    if (!pos.pinned) keepReading(el, pos);
    const top = el.scrollTop;
    const previous = pos.top;
    const nearEnd = el.scrollHeight - top - el.clientHeight <= 24;
    if (!pos.pinned) {
      // Reflow may clamp the reader to the end. Remember the lower offset,
      // but don't consume a pending downward scroll before its event arrives.
      pos.top = event ? top : Math.min(previous, top);
      // A delayed clamp event isn't a request to page back, even if the
      // transcript grows again before the event reaches onScroll.
      if (top < previous && nearEnd) pos.lastScroll = top;
      if (!event || top <= previous) return;
    }
    if (nearEnd) {
      pos.pinned = true;
      pos.anchor = null;
      pos.top = top;
      setAway(false);
    } else if (pos.pinned && top < previous) {
      // A late event from the last pin can see a bigger gap without movement.
      pos.pinned = false;
      pos.anchor = readingAnchor(el, logRef.current);
      pos.top = top;
      setAway(true);
    }
  }

  function onScroll(event) {
    track(event);
    const pos = position.current;
    if (pos.hidden) return;
    const el = scrollRef.current;
    const up = el.scrollTop < pos.lastScroll;
    pos.lastScroll = el.scrollTop;
    if (up && el.scrollTop < 80 && !pos.pinned) loadOlder();
  }
  function follow() {
    track(); // A real scroll can also beat both the resize and its scroll event.
    if (position.current.pinned && !position.current.hidden) latest();
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(follow);
    observer.observe(scrollRef.current);
    observer.observe(logRef.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(latest, [scope]);
  useLayoutEffect(() => {
    const anchor = page.current;
    if (anchor && anchor.note !== messages[0]) anchor.ready = true;
    follow();
  }, [messages, busy, liveAct, liveDiff, liveTurn]);
  return { scrollRef, logRef, onScroll, latest, away, beforeOlder };
}
