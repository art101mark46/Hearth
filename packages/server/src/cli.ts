#!/usr/bin/env node
import { networkInterfaces } from 'node:os';
import { VERSION, DEFAULT_DISCOVERY_PORT, PROTOCOL_VERSION } from '@hearth/protocol';
import { createHearthServer, consoleLogger, type HearthServerOptions } from './index.js';

const HELP = `hearth-server ${VERSION} — LAN messaging server for family games (protocol ${PROTOCOL_VERSION})

Usage: hearth-server [options]

Options:
  -p, --port <port>            HTTP + WebSocket port (default 8080; 0 picks a free port)
      --host <addr>            Interface to bind (default 0.0.0.0 = all interfaces)
      --name <name>            Friendly server name shown to clients (default "Hearth")
      --id <id>                Stable server id (default random per start)
      --secret <passcode>      Require this shared passcode from clients (default: open)
      --discovery-port <port>  UDP port for LAN discovery (default ${DEFAULT_DISCOVERY_PORT})
      --no-discovery           Disable UDP LAN discovery
      --static <dir>           Serve static files (your games / demo) from /
      --heartbeat-ms <ms>      WebSocket ping interval (default 10000)
      --grace-ms <ms>          Presence leave grace period on drops (default 5000)
      --quiet                  Only print warnings and errors
  -h, --help                   Show this help
  -v, --version                Print version
`;

function parseArgs(argv: string[]): { options: HearthServerOptions; quiet: boolean } {
  const options: HearthServerOptions = {};
  let quiet = false;
  let discoveryPort: number | undefined;

  const need = (flag: string, value: string | undefined): string => {
    if (value === undefined) throw new Error(`${flag} needs a value`);
    return value;
  };
  const int = (flag: string, value: string, min: number, max: number): number => {
    if (!/^\d+$/.test(value)) throw new Error(`${flag} must be an integer`);
    const n = Number(value);
    if (n < min || n > max) throw new Error(`${flag} must be between ${min} and ${max}`);
    return n;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    let value = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const next = () => (value !== undefined ? value : need(flag, argv[++i]));

    switch (flag) {
      case '-h':
      case '--help':
        process.stdout.write(HELP);
        process.exit(0);
      case '-v':
      case '--version':
        process.stdout.write(`${VERSION}\n`);
        process.exit(0);
      case '-p':
      case '--port':
        options.port = int(flag, next(), 0, 65535);
        break;
      case '--host':
        options.host = next();
        break;
      case '--name':
        options.name = next();
        break;
      case '--id':
        options.id = next();
        break;
      case '--secret':
        options.secret = next();
        break;
      case '--discovery-port':
        discoveryPort = int(flag, next(), 1, 65535);
        break;
      case '--no-discovery':
        options.discovery = false;
        break;
      case '--static':
        options.staticDir = next();
        break;
      case '--heartbeat-ms':
        options.heartbeatIntervalMs = int(flag, next(), 500, 600_000);
        break;
      case '--grace-ms':
        options.presenceGraceMs = int(flag, next(), 0, 600_000);
        break;
      case '--quiet':
        quiet = true;
        break;
      default:
        throw new Error(`unknown option ${arg}`);
    }
  }

  if (discoveryPort !== undefined) options.discovery = { port: discoveryPort };
  return { options, quiet };
}

function lanAddresses(): Array<{ iface: string; address: string }> {
  const out: Array<{ iface: string; address: string }> = [];
  for (const [iface, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface, address: a.address });
    }
  }
  return out;
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`hearth-server: ${(err as Error).message}\nTry --help.\n`);
    process.exit(2);
  }
  const { options, quiet } = parsed;
  const logger = consoleLogger(quiet);
  const server = createHearthServer({ ...options, logger });

  try {
    await server.start();
  } catch (err) {
    process.stderr.write(`hearth-server: failed to start: ${(err as Error).message}\n`);
    process.exit(1);
  }

  const { port } = server.address();
  if (!quiet) {
    console.log('');
    console.log(`  Hearth server "${options.name ?? 'Hearth'}" is up (protocol ${PROTOCOL_VERSION}, v${VERSION})`);
    console.log('');
    const lan = lanAddresses();
    if (lan.length === 0) {
      console.log(`  Local:    http://127.0.0.1:${port}/`);
    } else {
      for (const { iface, address } of lan) {
        console.log(`  On LAN:   http://${address}:${port}/   (${iface})`);
        console.log(`  Game WS:  ws://${address}:${port}/ws`);
      }
    }
    const dport = server.getDiscoveryPort();
    console.log(`  Discovery: ${dport ? `UDP ${dport} (clients use Hearth.discover())` : 'disabled'}`);
    console.log(`  Security:  ${options.secret ? 'shared passcode required' : 'open to anyone on this network'}`);
    console.log('');
    console.log('  Press Ctrl+C to stop.');
    console.log('');
  }

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, shutting down…`);
    server
      .stop()
      .catch((err) => logger.error('error while stopping', err))
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main();
