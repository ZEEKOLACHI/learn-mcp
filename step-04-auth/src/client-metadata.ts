import type { CimdOptions } from "@better-auth/cimd";

// An AI app can introduce itself with a web address that describes it (a Client ID
// Metadata Document). Our server then has to fetch an address a stranger chose. A
// Worker can't check which computer a name leads to, so we fetch only from the
// makers of the apps we support. To support another app, add its host here.
const ALLOWED_HOSTS = new Set(["claude.ai", "chatgpt.com"]);

function isAllowed(url: URL) {
	return url.protocol === "https:" && url.port === "" && ALLOWED_HOSTS.has(url.hostname);
}

export function isMetadataDocumentUrlAllowed(address: string) {
	return URL.canParse(address) && isAllowed(new URL(address));
}

export const fetchClientMetadataResource: CimdOptions["fetchClientMetadataResource"] = async (
	input,
	init,
) => {
	const request = new Request(input, { ...init, redirect: "manual" });
	// Checked here too, because a document can name a second address (its keys).
	if (!isAllowed(new URL(request.url))) throw new Error("This address is not on the allowed list.");
	const response = await fetch(request);
	// A redirect could lead anywhere, so it is refused. 304 is not a redirect: it
	// means "the copy you already have is still good".
	if (response.status >= 300 && response.status < 400 && response.status !== 304) {
		await response.body?.cancel();
		throw new Error(`The address answered with a redirect (${response.status}), which is refused.`);
	}
	return response;
};
