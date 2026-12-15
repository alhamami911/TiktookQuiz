/** Creates an element. Text always goes through text nodes, so viewer names and comments cannot inject HTML. */
export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key === 'class') element.className = value;
    else element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

const ACCESS_ENDED = 4001;

/** A WebSocket that reconnects by itself. The server sends the full state on every connection. */
export function connectLive(path, { onMessage, onOnline = () => {}, onEnded = () => {} }) {
  let socket;
  let timer;
  let attempt = 0;
  let stopped = false;

  function open() {
    socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`);
    socket.onmessage = (event) => {
      attempt = 0;
      if (stopped) return;
      onOnline(true);
      onMessage(JSON.parse(event.data));
    };
    socket.onclose = (event) => {
      if (stopped) return;
      onOnline(false);
      if (event.code === ACCESS_ENDED) {
        stopped = true;
        onEnded();
        return;
      }
      timer = setTimeout(open, Math.min(500 * 2 ** attempt++, 5000));
    };
  }
  open();

  return {
    send(message) {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      socket.close();
    },
  };
}

/** Counts down on the server's clock, so a wrong clock on the streaming PC does not matter. */
export function createCountdown(render) {
  let deadline = null;
  let offset = 0;
  const tick = () => {
    if (deadline === null) return;
    render(Math.max(0, deadline - (Date.now() + offset)));
  };
  setInterval(tick, 100);
  return {
    sync(serverNow) { offset = serverNow - Date.now(); },
    set(value) { deadline = value; tick(); },
  };
}

export const points = (n) => (n === 1 ? 'نقطة واحدة' : n === 2 ? 'نقطتان' : n <= 10 ? `${n} نقاط` : `${n} نقطة`);
