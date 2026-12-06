// coaching-mcp/tests/ssrf.test.ts — the gateway SSRF guard's address check.
// Gateways and client metadata documents fetch URLs a user (or anyone, for metadata documents)
// chooses, so every notation of an internal address must count as private: an IPv6 form that
// carries an IPv4 address is judged by that IPv4 address, however it is written.
import { describe, expect, it } from "vitest";
import { isPrivateAddress } from "../src/gateways.js";

describe("isPrivateAddress", () => {
  it("refuses private, loopback, link-local, CGNAT, multicast and reserved IPv4", () => {
    for (const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "127.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "172.21.0.11",
      "192.168.178.2",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "999.1.1.1",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("refuses every notation of an internal address inside IPv6", () => {
    for (const ip of [
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1", // the same, hex notation
      "0:0:0:0:0:ffff:a9fe:a9fe", // mapped 169.254.169.254, fully written out
      "::127.0.0.1", // IPv4-compatible (deprecated)
      "64:ff9b::a9fe:a9fe", // NAT64 of the metadata address
      "64:ff9b::10.0.0.1",
      "2002:c0a8:b202::1", // 6to4 of 192.168.178.2
      "fc00::1",
      "fd7a:115c:a1e0::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "not-an-ip:::",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("allows public addresses, including public IPv4 behind the IPv6 forms", () => {
    for (const ip of [
      "1.1.1.1",
      "93.184.216.34",
      "::ffff:1.1.1.1",
      "::ffff:101:101",
      "64:ff9b::1.1.1.1",
      "2002:0101:0101::1",
      "2606:4700:4700::1111",
      "2a00:1450:4001:80b::200e",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});
