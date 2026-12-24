export interface RealtimeEvent {
  type: string;
  game_id?: number;
  revision?: number;
}

type UrlProvider = string | (() => string | Promise<string>);

export class RealtimeClient {
  private urlProvider: UrlProvider;
  private onEvent: (event: RealtimeEvent) => void;
  private onReconnect?: () => void;
  private ws: WebSocket | null = null;
  private closed = false;
  private connecting = false;
  private hasOpened = false;
  private reconnectTimer: number | null = null;
  private reconnectDelay = 1000;

  constructor(
    urlProvider: UrlProvider,
    onEvent: (event: RealtimeEvent) => void,
    onReconnect?: () => void,
  ) {
    this.urlProvider = urlProvider;
    this.onEvent = onEvent;
    this.onReconnect = onReconnect;
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('online', this.onOnline);
  }

  connect(): void {
    if (this.closed || this.connecting || this.ws) return;
    this.connecting = true;
    void this.open();
  }

  private async open(): Promise<void> {
    let url: string;
    try {
      url = typeof this.urlProvider === 'function'
        ? await this.urlProvider()
        : this.urlProvider;
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }
    if (this.closed) {
      this.connecting = false;
      return;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.connecting = false;
    ws.addEventListener('open', () => {
      if (this.closed || this.ws !== ws) return;
      this.reconnectDelay = 1000;
      if (this.hasOpened) this.onReconnect?.();
      this.hasOpened = true;
    });
    ws.addEventListener('message', (event) => {
      if (this.closed || this.ws !== ws) return;
      try {
        const data = JSON.parse(String(event.data)) as RealtimeEvent;
        if (data && typeof data.type === 'string') this.onEvent(data);
      } catch {
        // Ignore malformed notifications.
      }
    });
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      if (this.ws === ws) ws.close();
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null || this.ws) return;
    const jitter = 0.75 + Math.random() * 0.5;
    const delay = Math.round(this.reconnectDelay * jitter);
    this.reconnectDelay = Math.min(15000, Math.round(this.reconnectDelay * 1.7));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private reconnectNow(): void {
    if (this.closed) return;
    if (this.ws) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectDelay = 1000;
    this.connect();
  }

  private onVisibility = () => {
    if (document.visibilityState === 'visible') this.reconnectNow();
  };

  private onOnline = () => {
    this.reconnectNow();
  };

  close(): void {
    this.closed = true;
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('online', this.onOnline);
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
    }
  }
}
