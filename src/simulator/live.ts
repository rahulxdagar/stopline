import { deviceKey, sign } from "../handlers/signature.ts";
import type { Instruction } from "../service/devices.ts";
import { between, type Random, seeded } from "./random.ts";
import { fateOf, pickModel, type Scenario } from "./scenario.ts";

export interface LiveFleetOptions {
  url: string;
  fleetSecret: string;
  scenario: Scenario;
  size: number;
  seed: number;
  fromVersion: string;
  toVersion: string;
  checkInMs: number;
  installMs: [number, number];
}

interface Device {
  id: string;
  model: string;
  version: string;
  random: Random;
}

/** Simulated devices that talk to a real API over HTTP, each signing with its own key. */
export class LiveFleet {
  /** Devices the update really broke. The server is never told; it has to work it out. */
  broken = 0;
  exposed = 0;
  failedRequests = 0;
  readonly #options: LiveFleetOptions;
  #running = true;

  constructor(options: LiveFleetOptions) {
    this.#options = options;
  }

  start(): void {
    const { size, seed, fromVersion, checkInMs } = this.#options;
    const pick = seeded(seed);
    for (let i = 0; i < size; i++) {
      const device: Device = {
        id: `device-${String(i).padStart(5, "0")}`,
        model: pickModel(pick),
        version: fromVersion,
        random: seeded(seed * 100_003 + i),
      };
      // One in twenty is switched off today.
      if (device.random() < 0.05) continue;
      void this.#live(device, device.random() * checkInMs);
    }
  }

  stop(): void {
    this.#running = false;
  }

  async #live(device: Device, firstWait: number): Promise<void> {
    const { checkInMs, installMs, toVersion } = this.#options;
    let crashesAt = Number.POSITIVE_INFINITY;
    await sleep(firstWait);
    while (this.#running) {
      const answer = await this.#checkIn(device);
      if (answer?.action === "ROLL_BACK") {
        await sleep(between(device.random, ...installMs));
        device.version = answer.version;
        crashesAt = Number.POSITIVE_INFINITY;
      } else if (answer?.action === "INSTALL") {
        await sleep(between(device.random, ...installMs));
        this.exposed += 1;
        const fate = fateOf(this.#options.scenario, device.model, device.random);
        if (fate.kind === "DROPS_OUT") return;
        if (fate.kind === "INSTALL_FAILS") {
          if (fate.causedByUpdate) this.broken += 1;
          await this.#report(device, answer.rolloutId, "FAILED", "Install failed");
        } else {
          if (fate.kind === "CRASHES") {
            if (fate.afterSeconds === 0) {
              this.broken += 1;
              return;
            }
            // Live runs are sped up: a minute in the scenario takes a second here.
            crashesAt = Date.now() + (fate.afterSeconds / 60) * 1000;
          }
          device.version = toVersion;
          await this.#report(device, answer.rolloutId, "INSTALLED");
        }
      }
      await sleep(checkInMs * between(device.random, 0.9, 1.1));
      if (Date.now() >= crashesAt) {
        this.broken += 1;
        return;
      }
    }
  }

  async #checkIn(device: Device): Promise<Instruction | null> {
    const { model, version } = device;
    const response = await this.#post(device, "check-in", { model, version, healthy: true });
    return response ? ((await response.json()) as Instruction) : null;
  }

  async #report(
    device: Device,
    rolloutId: string,
    outcome: "INSTALLED" | "FAILED",
    reason?: string,
  ): Promise<void> {
    const response = await this.#post(device, "reports", { rolloutId, outcome, reason });
    await response?.body?.cancel();
  }

  /** Devices shrug off a failed request and try again at the next check-in. */
  async #post(device: Device, action: string, payload: object): Promise<Response | null> {
    const path = `/devices/${device.id}/${action}`;
    const body = JSON.stringify(payload);
    const timestamp = String(Date.now());
    const signature = sign(deviceKey(this.#options.fleetSecret, device.id), {
      method: "POST",
      path,
      timestamp,
      body,
    });
    try {
      const response = await fetch(new URL(path, this.#options.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-device-timestamp": timestamp,
          "x-device-signature": signature,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return response;
      await response.body?.cancel();
    } catch {
      // Counted below.
    }
    this.failedRequests += 1;
    return null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
