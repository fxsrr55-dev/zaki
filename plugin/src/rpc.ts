import { Rpc } from "@opencode/plugin"

// The Desktop GUI half has no filesystem access, so it never reads the control token itself: it
// asks for it here, over the server's own authenticated RPC channel, and sends it as a bearer
// header to the loopback control API.
export const InfiniteRpc = Rpc.define({
  id: "opencode.infinite",
  methods: {
    health: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: { detail: { type: "string" }, vpn: { type: "string" }, provider: { type: "string" } },
        required: ["detail", "vpn", "provider"],
        additionalProperties: false,
      },
    },
    control: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: { token: { type: "string" } },
        required: ["token"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
