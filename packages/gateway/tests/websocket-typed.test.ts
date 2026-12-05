import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket as WsClient } from "ws";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { NodeGatewayWebSocket } from "../src/websocket";

describe("B-W7-18/B-W7-19: the node gateway websocket surfaces errors and failed sends typed", () => {
  let server: Server;
  let serverSide: NodeGatewayWebSocket | undefined;
  let accepted: Promise<void>;
  let url: string;
  let client: WsClient;

  beforeAll(async () => {
    server = createServer();
    server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
      const gateway = new NodeGatewayWebSocket(request, socket, head);
      accepted = gateway.accept();
      void accepted.then(() => {
        serverSide = gateway;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    try {
      client?.terminate();
    } catch {
      // already gone
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("a healthy text roundtrip still works (the guard)", async () => {
    client = new WsClient(url);
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    await accepted;
    const received = serverSide!.receive();
    client.send("hello");
    const message = await received;
    expect(message).toEqual({ type: "text", data: "hello" });

    const delivered = new Promise<Buffer>((resolve) => client.once("message", resolve));
    await serverSide!.sendText("world");
    const [data] = await delivered.then((payload) => [payload.toString("utf8")]);
    expect(data).toBe("world");
  });

  it("a socket error surfaces as a typed error message with the cause, never a clean close (B-W7-19)", async () => {
    // A reserved opcode (3) written as a RAW masked frame at the socket
    // forces the ws server-side to emit a deterministic protocol error.
    const rawFrame = Buffer.from([0x83, 0x80, 0x00, 0x00, 0x00, 0x00]);
    (client as unknown as { _socket: import("node:net").Socket })._socket.write(rawFrame);

    const message = await serverSide!.receive();
    expect(message.type).toBe("error");
    if (message.type === "error") {
      expect(message.message.toLowerCase()).toMatch(/invalid|opcode|frame/);
    }
  });

  it("a send over a dead socket fails typed instead of silently discarding (B-W7-18)", async () => {
    await expect(serverSide!.sendText("after-death")).rejects.toThrow(/not open|closed/i);
    await expect(serverSide!.sendBinary(new Uint8Array([1]))).rejects.toThrow(/not open|closed/i);
  });
});
