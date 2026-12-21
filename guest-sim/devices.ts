export type DeviceMode = 'online' | 'offline' | 'flaky' | 'lose-ack' | 'slow-ack';

export interface InboxItem {
  messageId: string;
  confirmationCode: string;
  reservationId: string;
  channel?: 'sms' | 'email';
  firstReceivedAt: string;
  receivedCount: number;
  acksSent: number;
}

export interface DeviceView {
  guest: string;
  mode: DeviceMode;
  dropRate: number;
  slowAckMs: number;
  received: number;
  displayed: number;
  inbox: InboxItem[];
}

interface DeviceState extends DeviceView {
  inboxById: Map<string, InboxItem>;
}

export class DeviceRegistry {
  private readonly devices = new Map<string, DeviceState>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  get(guest: string): DeviceView {
    return this.view(this.state(guest));
  }

  list(): DeviceView[] {
    return [...this.devices.values()].map((device) => this.view(device));
  }

  setMode(guest: string, changes: { mode: DeviceMode; dropRate?: number; slowAckMs?: number }): DeviceMode {
    const device = this.state(guest);
    const previousMode = device.mode;
    device.mode = changes.mode;
    if (changes.dropRate !== undefined) device.dropRate = changes.dropRate;
    if (changes.slowAckMs !== undefined) device.slowAckMs = changes.slowAckMs;
    return previousMode;
  }

  receive(
    guest: string,
    message: { messageId: string; confirmationCode: string; reservationId: string; channel?: 'sms' | 'email' },
  ): { duplicate: boolean; item: InboxItem } {
    const device = this.state(guest);
    let item = device.inboxById.get(message.messageId);
    const duplicate = item !== undefined;
    if (!item) {
      // Field by field, not a spread: the caller passes the whole message, and its ack token must
      // not end up in the device view.
      item = {
        messageId: message.messageId,
        confirmationCode: message.confirmationCode,
        reservationId: message.reservationId,
        ...(message.channel ? { channel: message.channel } : {}),
        firstReceivedAt: this.now().toISOString(),
        receivedCount: 0,
        acksSent: 0,
      };
      device.inboxById.set(message.messageId, item);
      device.inbox.push(item);
      device.displayed += 1;
    }
    item.receivedCount += 1;
    device.received += 1;
    return { duplicate, item };
  }

  countAck(guest: string, messageId: string): void {
    const item = this.state(guest).inboxById.get(messageId);
    if (item) item.acksSent += 1;
  }

  private state(guest: string): DeviceState {
    let device = this.devices.get(guest);
    if (!device) {
      device = {
        guest,
        mode: 'online',
        dropRate: 0.5,
        slowAckMs: 5000,
        received: 0,
        displayed: 0,
        inbox: [],
        inboxById: new Map(),
      };
      this.devices.set(guest, device);
    }
    return device;
  }

  private view(device: DeviceState): DeviceView {
    return {
      guest: device.guest,
      mode: device.mode,
      dropRate: device.dropRate,
      slowAckMs: device.slowAckMs,
      received: device.received,
      displayed: device.displayed,
      inbox: device.inbox.map((item) => ({ ...item })),
    };
  }
}
