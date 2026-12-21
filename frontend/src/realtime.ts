export interface RealtimeEvent {
  type: string;
  game_id?: number;
}

export class RealtimeClient {
  private url: string;
  private onEvent: (event: RealtimeEvent) => void;
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: number | null = null;
  private reconnectDelay = 1000;

  constructor(url: string, onEvent: (event: RealtimeEvent) => void) {
    this.url = url;
    this.onEvent = onEvent;
  }

  connect(): void {
    if (this.closed) return;
    try {
      this.ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws.addEventListener('open', () => {
      this.reconnectDelay = 1000;
    });
    this.ws.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(String(event.data)) as RealtimeEvent;
        if (data && typeof data.type === 'string') this.onEvent(data);
      } catch {
        // Ignore malformed notifications.
      }
    });
    this.ws.addEventListener('close', () => {
      this.ws = null;
      this.scheduleReconnect();
    });
    this.ws.addEventListener('error', () => {
      this.ws?.close();
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(5000, Math.round(this.reconnectDelay * 1.5));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
