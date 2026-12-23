import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as dbus from 'dbus-next';
import { log } from '../log.js';

// MCP clients often launch stdio servers with a minimal environment, so the
// session bus address may be missing. Fall back to the standard per-user
// socket before letting dbus-next guess via DISPLAY (which fails headless).
function sessionBusAddress(): string | undefined {
  const configured = process.env.DBUS_SESSION_BUS_ADDRESS?.trim();
  if (configured) return configured;
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  const candidates = [
    ...(runtimeDir ? [join(runtimeDir, 'bus')] : []),
    `/run/user/${process.getuid?.() ?? ''}/bus`,
  ];
  for (const socketPath of candidates) {
    if (socketPath && existsSync(socketPath)) return `unix:path=${socketPath}`;
  }
  return undefined;
}

export const BRIDGE_BUS_NAME = 'org.gnome.Builder.Mcp';
export const BRIDGE_OBJECT_PATH = '/org/gnome/Builder/Mcp';
export const BRIDGE_INTERFACE = 'org.gnome.Builder.Mcp1';

export interface BridgeErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

interface BridgeEnvelope<T> {
  ok: boolean;
  result?: T;
  error?: BridgeErrorPayload;
}

export class BridgeCallError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'BridgeCallError';
    this.code = code;
    this.details = details;
  }
}

function mapTransportError(error: unknown): BridgeCallError {
  if (error instanceof BridgeCallError) return error;
  const err = error as { type?: string; message?: string };
  const type = err.type ?? '';
  const message = err.message ?? String(error);

  if (
    type === 'org.freedesktop.DBus.Error.ServiceUnknown' ||
    type === 'org.freedesktop.DBus.Error.NameHasNoOwner'
  ) {
    return new BridgeCallError(
      'not_connected',
      'Builder plugin is not reachable on the session bus. Start GNOME Builder; if it is running, check that the builder-mcp plugin is installed.',
      { dbusError: type }
    );
  }
  if (type === 'org.freedesktop.DBus.Error.NoReply' || type === 'org.freedesktop.DBus.Error.Timeout') {
    return new BridgeCallError('timeout', `Builder bridge did not reply: ${message}`, { dbusError: type });
  }
  return new BridgeCallError('not_connected', `Cannot reach Builder bridge: ${message}`, {
    dbusError: type || undefined,
  });
}

export interface BridgeCallOptions {
  timeoutMs?: number;
}

export interface BridgeLike {
  call<T>(method: string, params?: Record<string, unknown>, options?: BridgeCallOptions): Promise<T>;
}

export class BridgeClient {
  private bus: dbus.MessageBus | null = null;
  private iface: dbus.ClientInterface | null = null;
  private connecting: Promise<dbus.ClientInterface> | null = null;

  async call<T>(method: string, params: Record<string, unknown> = {}, options: BridgeCallOptions = {}): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 15000;
    const iface = await this.getInterface();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const callPromise = iface.Call(method, JSON.stringify(params)) as Promise<string>;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new BridgeCallError('timeout', `Bridge call "${method}" timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
    });

    let raw: string;
    try {
      raw = await Promise.race([callPromise, timeoutPromise]);
    } catch (error) {
      if (error instanceof BridgeCallError) throw error;
      this.reset();
      throw mapTransportError(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    let envelope: BridgeEnvelope<T>;
    try {
      envelope = JSON.parse(raw) as BridgeEnvelope<T>;
    } catch {
      throw new BridgeCallError('internal', 'Bridge returned invalid JSON');
    }

    if (!envelope.ok || envelope.error) {
      const err = envelope.error;
      throw new BridgeCallError(err?.code ?? 'internal', err?.message ?? 'Bridge call failed', err?.details);
    }
    return envelope.result as T;
  }

  close(): void {
    this.reset();
  }

  private reset(): void {
    if (this.iface) {
      log('resetting D-Bus bridge connection');
    }
    this.iface = null;
    this.connecting = null;
    if (this.bus) {
      try {
        this.bus.disconnect();
      } catch {
        // already closed
      }
      this.bus = null;
    }
  }

  private async getInterface(): Promise<dbus.ClientInterface> {
    if (this.iface) return this.iface;
    if (!this.connecting) {
      this.connecting = this.connect().catch((error: unknown) => {
        this.connecting = null;
        throw mapTransportError(error);
      });
    }
    return this.connecting;
  }

  private async connect(): Promise<dbus.ClientInterface> {
    const address = sessionBusAddress();
    const bus = dbus.sessionBus(address ? { busAddress: address } : {});
    bus.on('error', (error: Error) => log(`D-Bus connection error: ${error.message}`));

    const connectTimeoutMs = 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new BridgeCallError('not_connected', `Session bus connect timed out after ${connectTimeoutMs} ms`));
      }, connectTimeoutMs);
      timer.unref?.();
    });

    try {
      const object = await Promise.race([
        bus.getProxyObject(BRIDGE_BUS_NAME, BRIDGE_OBJECT_PATH),
        timeout,
      ]);
      const iface = object.getInterface(BRIDGE_INTERFACE);
      this.bus = bus;
      this.iface = iface;
      log(`D-Bus bridge ready at ${BRIDGE_BUS_NAME} ${BRIDGE_OBJECT_PATH}`);
      return iface;
    } catch (error) {
      try {
        bus.disconnect();
      } catch {
        // ignore
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
