import { convertToLlm, type ExtensionAPI, serializeConversation } from "@earendil-works/pi-coding-agent";
import { compactByEdits } from "./compact.ts";

export default function compactEdits(pi: ExtensionAPI) {
	pi.on("session_before_compact", compactByEdits((messages) => serializeConversation(convertToLlm(messages))));
}
