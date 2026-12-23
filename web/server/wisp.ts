// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// /wisp/: the relay for this server's own page (wisp-relay.ts), in a build
// with KW_WISP_RELAY=1 (vite.config.ts). KW_WISP_RELAY=0 in the running
// server's environment turns it off without a build.
import { defineWebSocketHandler } from "nitro";
import { WispRelay, sameOrigin } from "./wisp-relay.ts";

const MAX_PAGES = 128;
const relays = new Map<string, WispRelay>();

export default defineWebSocketHandler({
	upgrade(request) {
		if (process.env.KW_WISP_RELAY === "0") return new Response(null, { status: 404 });
		if (!sameOrigin(request.headers)) return new Response(null, { status: 403 });
		if (relays.size >= MAX_PAGES) return new Response(null, { status: 503 });
	},
	open(peer) {
		relays.set(peer.id, new WispRelay({
			send: (data) => { peer.send(data); },
			close: () => peer.close(1008),
			buffered: () => peer.websocket.bufferedAmount ?? 0,
		}));
	},
	message(peer, message) { relays.get(peer.id)?.message(message.uint8Array()); },
	drain(peer) { relays.get(peer.id)?.drained(); },
	close(peer) {
		relays.get(peer.id)?.close();
		relays.delete(peer.id);
	},
});
