// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// Keep the preceding load's navigation and visibility markers in this tab.

const REQUEST = "kw-page-reload";
const LIFECYCLE = "kw-page-lifecycle";
const REQUEST_AGE_MS = 120000;

export function notePageReload(reason: string): void {
	try { sessionStorage.setItem(REQUEST, `${Date.now()}|${reason}`); } catch {}
}

export function pageLoadDiagnostic(): { value: string; note: string } | null {
	let request: string | null = null, previous: string | null = null;
	try {
		request = sessionStorage.getItem(REQUEST);
		sessionStorage.removeItem(REQUEST);
		previous = sessionStorage.getItem(LIFECYCLE);
	} catch {}

	const save = (event: string) => { try { sessionStorage.setItem(LIFECYCLE, event); } catch {} };
	let leaving = false;
	const saveVisibility = () => { if (!leaving) save(document.visibilityState); };
	document.addEventListener("visibilitychange", saveVisibility);
	addEventListener("pagehide", () => { leaving = true; save("pagehide"); });
	addEventListener("pageshow", () => { leaving = false; saveVisibility(); });
	saveVisibility();

	const [time, reason] = request?.split("|", 2) ?? [];
	const age = Date.now() - Number(time);
	const requested = age >= 0 && age < REQUEST_AGE_MS ? reason : undefined;
	const discarded = (document as Document & { wasDiscarded?: boolean }).wasDiscarded;
	const navigation = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
	if (!requested && !discarded && navigation !== "reload" && !previous) return null;

	const value = requested ?? (discarded ? "Browser discarded the previous page"
		: navigation === "reload" ? "Browser reported a reload" : "New document");
	const note = previous === "pagehide" ? "The previous page reported leaving"
		: previous === "visible" || previous === "hidden" ? `The previous page last reported that it was ${previous}` : "";
	return { value, note };
}
