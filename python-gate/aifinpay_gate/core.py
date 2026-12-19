"""The gate — a framework-agnostic decision function.

A port of gate/src/core.ts (createGate), in the same order, with the same
answers and the same sentences — tests/test_parity.py replays scenarios
recorded from the Node package and requires identical results. The ASGI and
WSGI adapters are thin wrappers around :meth:`Gate.decide`.

What it deliberately does not do, as in Node: free-unit allowances, daily caps
and per-agent blocks stay in the hosted control plane, so there is one source
of truth for a rule the merchant edits in the dashboard.
"""

import math
import re
import sys
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, FrozenSet, Iterable, List, Optional, Protocol, Sequence

from .agents import classify_agent
from .challenge import DEFAULT_API_BASE, build_challenge
from .identity import VERSION, charge_of
from .license import license_headers, receipt_license
from .operator_policy import decide_operator, normalize_operator_policy
from .path import before_mark, inspect_path, spelled_as_path
from .pricing import valid_batch, weight_for_tier, weighted_minimum, weighted_price
from .reporter import GateReporter, GateReporterV2, _context, _utc_now
from .scope import pattern_covers, scope_covers
from .stores import MemoryStore
from .traffic import HEADER_EDGE_COUNTED, edge_counted
from .verify import DEFAULT_ISSUER, DEFAULT_JWKS_URI, Verifier

DETAIL_QUOTA_EXHAUSTED = "quota exhausted — prepay the next batch"
DETAIL_RECEIPT_EXPIRED = "receipt expired — prepay a new batch"
DETAIL_VERIFY_FAILED = "receipt verification failed (signature/issuer/audience)"
HEADER_QUOTA_REMAINING = "AIFP-Quota-Remaining"
# On every response from a gate in shadow mode. Enforce sends no such header —
# its 402 says what it is.
HEADER_MODE = "AIFP-Mode"
# On a shadow response the gate would have refused: the status it decided on.
HEADER_SHADOW_STATUS = "AIFP-Shadow-Status"
# On an answer that depends on who asked: a shared cache keyed by URL must not
# hand it to the next caller.
NO_STORE = "private, no-store, max-age=0"
# These outrank Cache-Control at the CDN they address, so a paid answer must not carry them.
CDN_CACHE_HEADERS = frozenset({
    "cdn-cache-control", "surrogate-control", "cloudflare-cdn-cache-control",
    "vercel-cdn-cache-control", "netlify-cdn-cache-control",
    "edge-control", "akamai-cache-control", "x-accel-expires",
})
MODES = ("shadow", "enforce")
NETWORK_MODES = ("live", "test")
TIERS = ("standard", "complex", "premium")


class GateRequest(Protocol):
    path: str

    def header(self, name: str) -> Optional[str]: ...


@dataclass
class SimpleRequest:
    """A request as the gate needs it: a path, headers and (for routes) a method."""

    path: str
    headers: Dict[str, str] = field(default_factory=dict)
    method: str = "GET"
    # The client's address; only unproven_pays reads it. Behind a proxy, the real client's.
    ip: Optional[str] = None

    def __post_init__(self):
        self._lower = {k.lower(): v for k, v in self.headers.items()}

    def header(self, name: str) -> Optional[str]:
        return self._lower.get(name.lower())


def _route_price(route: "Optional[Route]") -> int:
    if route is None or not route.paywall:
        return 0
    return route.weight or weight_for_tier(route.tier)


@dataclass(frozen=True)
class Route:
    """One paid route. ``pattern`` is exact or ends in ``/*`` (the section and
    everything under it) — the same matcher as the hosted gateway. The longest
    matching pattern wins. ``methods=None`` gates every method."""

    pattern: str
    tier: str = "standard"
    weight: Optional[int] = None
    methods: Optional[FrozenSet[str]] = None
    paywall: bool = True

    def __post_init__(self):
        if not self.pattern.startswith("/"):
            raise ValueError(f'route pattern must start with "/": {self.pattern!r}')
        if "*" in self.pattern[:-1] or (self.pattern.endswith("*") and not self.pattern.endswith("/*")):
            raise ValueError(f'only a trailing "/*" wildcard is supported: {self.pattern!r}')
        if self.tier not in TIERS:
            raise ValueError(f"tier must be one of {TIERS}: {self.tier!r}")
        if self.weight is not None:
            weighted_price(self.weight)
        if self.methods is not None:
            # A bare string is one method. Iterating it would gate "P", "O",
            # "S", "T", match nothing, and leave a paid route free.
            methods = [self.methods] if isinstance(self.methods, str) else self.methods
            object.__setattr__(self, "methods", frozenset(m.upper() for m in methods))


@dataclass
class GateResult:
    ok: bool
    status: int
    headers: Dict[str, str]
    body: Optional[Dict[str, Any]] = None
    aifp: Optional[Dict[str, Any]] = None

    def as_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"ok": self.ok, "status": self.status, "headers": self.headers}
        if self.body is not None:
            out["body"] = self.body
        if self.aifp is not None:
            out["aifp"] = self.aifp
        return out


def _payer_key(address: str, chain: Optional[str]) -> str:
    """As the backend's payment-auth subject(): one account in the spelling each chain allows."""
    if chain == "aptos" and re.fullmatch(r"0x[0-9a-fA-F]+", address):
        return "0x" + address[2:].lower().rjust(64, "0")
    return address.lower() if re.fullmatch(r"0x[0-9a-fA-F]{40}", address) else address


def _json_headers(**extra: str) -> Dict[str, str]:
    return {"Content-Type": "application/json", "Cache-Control": NO_STORE, **extra}


class Gate:
    """Decide whether a request is served, and meter it.

    Two ways to mount it, as in Node:

    * ``Gate(merchant_id, resource="/api/search", tier="complex")`` — one paid
      resource; every request handed to it is charged against it.
    * ``Gate(merchant_id, routes=[Route("/create", "premium", methods={"POST"}),
      Route("/api/*")])`` — for middleware over a whole app: matched routes are
      charged, :meth:`decide` returns ``None`` for everything else.
    """

    def __init__(
        self,
        merchant_id: str,
        *,
        resource: Optional[str] = None,
        tier: str = "standard",
        weight: Optional[int] = None,
        mode: str = "enforce",
        routes: Optional[Sequence[Route]] = None,
        store: Any = None,
        issuer: str = DEFAULT_ISSUER,
        jwks_uri: str = DEFAULT_JWKS_URI,
        jwks: Optional[Dict[str, Any]] = None,
        key_prefix: str = "aifp:",
        clock_tolerance_s: int = 30,
        api_base: Optional[str] = None,
        min_batch_units: Optional[int] = None,
        replay: str = "auto",
        require_agent_match: bool = True,
        case_sensitive: bool = False,
        network_mode: Any = None,
        on_store_error: str = "closed",
        on_event: Optional[Callable[[Dict[str, Any]], None]] = None,
        reporting: Any = None,
        reporting_context: Optional[Callable[[GateRequest], Dict[str, Any]]] = None,
        allow: Optional[Callable[[Dict[str, Any]], bool]] = None,
        should_charge: Optional[Callable[[GateRequest], bool]] = None,
        operator_policy: Any = None,
        about: Optional[Callable[[GateRequest], Optional[Dict[str, Any]]]] = None,
        now: Callable[[], float] = time.time,
        traffic: bool = True,
        country_header: Optional[str] = "cf-ipcountry",
        network_header: Optional[str] = None,
    ):
        if not merchant_id:
            raise ValueError("Gate: merchant_id is required")
        legacy_reporter = getattr(on_event, "__self__", on_event)
        if reporting is not None and isinstance(legacy_reporter, GateReporter):
            raise ValueError("Gate: choose one reporting version")
        if isinstance(reporting, GateReporter) and not isinstance(reporting, GateReporterV2):
            raise ValueError("Gate: reporting requires the explicit v2 producer")
        if resource is not None and routes is not None:
            raise ValueError("Gate: pass either resource (one mount) or routes (middleware), not both")
        # Minimum batch the 402 advertises, 6-dp stable minor units; match the server's AIFP_MIN_BATCH_UNITS.
        if min_batch_units is not None and (
                isinstance(min_batch_units, bool) or not isinstance(min_batch_units, int) or min_batch_units <= 0):
            raise ValueError(f"min_batch_units must be a positive integer: {min_batch_units!r}")
        if replay not in ("auto", "always", "off"):
            raise ValueError("replay must be auto, always or off")
        if on_store_error not in ("closed", "open"):
            raise ValueError("on_store_error must be closed or open")
        # "Shadow" with a capital, "observe", "off": a mode the gate does not
        # know must not silently become enforce (a 402 to traffic the merchant
        # meant to watch) or shadow (a paywall that stops charging).
        if mode not in MODES:
            raise ValueError(f'mode must be "shadow" or "enforce": {mode!r}')
        if not callable(network_mode) and network_mode is not None and network_mode not in NETWORK_MODES:
            raise ValueError(f'network_mode must be "live" or "test": {network_mode!r}')
        # As Route does: an unknown tier would price the mount as standard.
        if tier not in TIERS:
            raise ValueError(f"tier must be one of {TIERS}: {tier!r}")
        self.merchant_id = merchant_id
        self.resource = resource
        self.tier = tier
        if weight is not None:
            weighted_price(weight)
        self.mount_weight = weight if weight is not None else weight_for_tier(tier)
        # "enforce" (the default, and what every install without a mode has
        # always done) answers 402 / 403 / 503. "shadow" makes exactly the same
        # decision and emits exactly the same event, then serves the request
        # anyway: the money path is untouched, so a site can watch its agent
        # traffic in the dashboard before it charges. Nothing flips a live
        # paywall into shadow.
        self.mode = mode
        self.routes: Optional[List[Route]] = list(routes) if routes is not None else None
        self.store = store if store is not None else MemoryStore()
        self.key_prefix = key_prefix
        self.api_base = api_base
        self.min_batch_units = min_batch_units
        prices = ([(tier, self.mount_weight)] if self.routes is None else
                  [(r.tier, r.weight or weight_for_tier(r.tier)) for r in self.routes if r.paywall])
        for route_tier, units in prices:
            if not valid_batch(route_tier, units, weighted_minimum(units, min_batch_units)):
                raise ValueError("weighted batch outside supported billing units")
        self.replay = replay
        # A caller naming someone other than the payer is refused; a caller naming
        # nobody is served. Anti-accident, not anti-theft: the header is a claim.
        self.require_agent_match = require_agent_match
        # Most origins serve /A and /a as one page, so a case change must not buy
        # a cheaper price or walk around a route. True for an origin where they differ.
        self.case_sensitive = case_sensitive
        # Which network this site charges on: "live", "test", or a callable
        # returning the current one. None refuses a test receipt and takes a live one.
        self.network_mode = network_mode
        self.on_store_error = on_store_error
        self.on_event = on_event
        self.reporting = reporting
        self.reporting_context = reporting_context
        self.allow = allow
        self.should_charge = should_charge
        # The merchant's allow / charge / block per operator, as the public
        # merchant view carries it (GET /v1/merchants/:id → operator_rules,
        # operator_default): a dict, or a callable returning the current one.
        # Applied after classification and before should_charge; see
        # operator_policy.py. None, or a policy without rules, changes nothing.
        self.operator_policy = operator_policy
        # What the page is, added to the 402 as plain text; a raise or another shape leaves the 402 unchanged.
        self.about = about
        self._now = now
        self.verify = Verifier(issuer, merchant_id, clock_tolerance_s, jwks_uri, jwks, now=now)
        # What the gate is mounted on; the ASGI and WSGI adapters set their own word.
        self.platform = "python"
        # Country from a header the site's CDN sets; network only from one the site names.
        self.country_header = country_header or None
        self.network_header = network_header or None
        # Every reporter this gate feeds names it and, unless traffic=False, takes its traffic.
        self._traffic = []
        for owner in (legacy_reporter, reporting):
            if isinstance(owner, GateReporter):
                owner._gate = self
                if traffic is not False and owner._traffic not in self._traffic:
                    self._traffic.append(owner._traffic)

    def identity(self) -> Dict[str, Any]:
        """What ``AIFP-Gate`` says about this gate."""
        return {"pkg": "py", "ver": VERSION, "platform": self.platform, "mode": self.mode,
                "charge": charge_of(self.should_charge)}

    # ── routing ─────────────────────────────────────────────────────────────

    def route_for(self, path: str, method: Optional[str] = None) -> Optional[Route]:
        asked = inspect_path(path, case_sensitive=self.case_sensitive).path
        own = self._best_route(asked, method)
        before = before_mark(asked, case_sensitive=self.case_sensitive)
        if before is None:
            return own
        # Either page may be what the origin serves, so the dearer one sets the price.
        other = self._best_route(before, method)
        return other if _route_price(other) > _route_price(own) else own

    def _best_route(self, asked: str, method: Optional[str]) -> Optional[Route]:
        best: Optional[Route] = None
        best_rank = -1
        for r in self.routes or ():
            if r.methods is not None and method is not None and method.upper() not in r.methods:
                continue
            pattern = spelled_as_path(r.pattern, case_sensitive=self.case_sensitive)
            if not pattern_covers(pattern, asked):
                continue
            # An exact pattern wins, then the longest wildcard. On a tie the paid one wins.
            rank = len(pattern) if pattern.endswith("/*") else sys.maxsize
            if rank > best_rank or (rank == best_rank and best is not None and not best.paywall and r.paywall):
                best, best_rank = r, rank
        return best

    def discovery_resources(self) -> List[Dict[str, Any]]:
        if self.routes is None:
            custom = {"weight": self.mount_weight} if self.mount_weight != weight_for_tier(self.tier) else {}
            return [{"resource": self.resource, "tier": self.tier, **custom}] if self.resource else []
        return [{"resource": r.pattern, "tier": r.tier, **({"weight": r.weight} if r.weight is not None else {})}
                for r in self.routes if r.paywall]

    # ── helpers ─────────────────────────────────────────────────────────────

    def reporting_for(self, req: GateRequest, result: GateResult):
        """Snapshot only consented observational context for a covered decision.

        Adapter owns response lifecycle; decide() never asserts emitted bytes.
        Open/exempt/uncovered requests are not paid admissions. Caller UUIDs
        are supplied by the integrator, never derived from agent/wallet/UA/IP.
        """
        if self.reporting is None or result is None:
            return None
        # A mount with no resource names the raw path, which is private.
        if self.routes is None and not self.resource:
            return None
        if result.ok and (not result.aifp or result.aifp.get("mode") != "paid"):
            return None
        if not result.ok and result.status != 402:
            return None
        resource = (result.aifp or result.body or {}).get("resource")
        try:
            if not GateReporterV2._valid_resource(resource):
                return None
            context = _context(self.reporting_context(req) if self.reporting_context else {})
            token = req.header("AIFP-Reporting-Token")
            if token and "reporting_token" not in context:
                try:
                    context = _context({**context, "reporting_token": token})
                except (ValueError, TypeError):
                    pass  # Invalid correlation leaves the ordinary observation.
            return resource, context
        except Exception:
            return None

    def report_observation(self, observation, name: str, **terminal):
        """Non-load-bearing adapter hook; never copies a request or receipt."""
        if observation is None:
            return
        resource, context = observation
        try:
            self.reporting.on_event({"id": str(uuid.uuid4()), "name": name, "resource": resource,
                                     "at": _utc_now(), **context, **terminal})
        except Exception:
            pass

    def _emit(self, event: Dict[str, Any], who: Dict[str, Any]) -> None:
        if self.on_event is None:
            return
        # A mount with no resource names the raw path, which is private.
        unregistered = {"unregistered": True} if self.routes is None and not self.resource else {}
        try:
            self.on_event({**event, **who, **unregistered})
        except Exception:  # noqa: BLE001 — observability is never load-bearing
            pass

    def _charges(self, req: GateRequest) -> bool:
        """WHO pays. A predicate that raises charges."""
        if self.should_charge is None:
            return True
        try:
            return bool(self.should_charge(req))
        except Exception:  # noqa: BLE001
            return True

    def _allowed(self, ctx: Dict[str, Any]) -> bool:
        if self.allow is None:
            return True
        try:
            return self.allow(ctx) is not False
        except Exception:  # noqa: BLE001 — a throwing veto is "no opinion"
            return True

    def _refuse(self, resource: str, weight: int, result: GateResult, agent: Optional[str]) -> GateResult:
        """Shadow: by the time a refusal is built its event has already been
        emitted, so the refusal is kept as ``aifp["shadow"]`` and the request
        is served instead. Same event stream as enforce; a 200 wherever
        enforce would have sent 402, 403 or 503. Nothing is metered — a call
        enforce refuses never consumed a unit either."""
        if self.mode != "shadow":
            return result
        body = result.body or {}
        return GateResult(True, 200, {HEADER_MODE: "shadow", HEADER_SHADOW_STATUS: str(result.status), "Cache-Control": NO_STORE}, aifp={
            "agent": agent, "receipt_id": "", "resource": resource, "weight": 0,
            "unit_quota": 0, "used": 0, "remaining": 0, "mode": "shadow",
            "shadow": {"status": result.status, "error": body.get("error"), "detail": body.get("detail"),
                       "weight": weight},
        })

    def _describe(self, req: GateRequest) -> Any:
        """The site's own function: a raise is the same as saying nothing."""
        if self.about is None or self.mode != "enforce":
            return None
        try:
            return self.about(req)
        except Exception:  # noqa: BLE001
            return None

    def _challenge(self, resource: str, weight: int, tier: str, detail: Optional[str] = None, *,
                   who: Dict[str, Any], agent: Optional[str] = None, req: Optional[GateRequest] = None) -> GateResult:
        self._emit({"kind": "402", "resource": resource, "weight": weight, "detail": detail}, who)
        body = build_challenge(self.merchant_id, resource, tier, weight, detail=detail, api_base=self.api_base,
                               min_batch_units=self.min_batch_units,
                               about=self._describe(req) if req is not None else None)
        return self._refuse(resource, weight, GateResult(False, 402, _json_headers(), body=body), agent)

    def _forbid(self, resource: str, weight: int, detail: str, *, who: Dict[str, Any],
                agent: Optional[str] = None, event_detail: Optional[str] = None) -> GateResult:
        # ``event_detail`` is what the dashboard reads; it differs from the body
        # only for an operator rule, where the caller is told "merchant policy"
        # and the event names the rule.
        self._emit({"kind": "403", "resource": resource, "weight": weight,
                    "detail": detail if event_detail is None else event_detail}, who)
        return self._refuse(resource, weight,
                            GateResult(False, 403, _json_headers(), body={"error": "AIFP-403", "detail": detail}),
                            agent)

    def _free(self, resource: str, agent: Optional[str], mode: str, paywall_header: str) -> GateResult:
        return GateResult(True, 200, {"AIFP-Paywall": paywall_header}, aifp={
            "agent": agent, "receipt_id": "", "resource": resource, "weight": 0,
            "unit_quota": 0, "used": 0, "remaining": 0, "mode": mode,
        })

    def _operator_policy(self) -> Optional[Dict[str, Any]]:
        """The policy in force for this request, as the control plane shaped
        it: a callable is read per request, so a rule saved on the dashboard
        applies without a restart."""
        raw = self.operator_policy() if callable(self.operator_policy) else self.operator_policy
        return normalize_operator_policy(raw)

    def _serve_exempt(self, resource: str, weight: int, path: str, *, who: Dict[str, Any],
                      agent: Optional[str], detail: Optional[str] = None) -> GateResult:
        """Served free, unmetered: the merchant's ``allow`` veto still has the
        last word. Shared by the should_charge exemption and an operator rule
        that says allow — the one difference is the ``detail`` naming the rule."""
        if not self._allowed({"path": path, "resource": resource, "weight": weight,
                              "agent": agent, "receipt_id": None}):
            return self._forbid(resource, weight, "blocked by merchant policy", who=who, agent=agent)
        event = {"kind": "serve", "resource": resource, "weight": weight, "agent": agent, "exempt": True}
        if detail is not None:
            event["detail"] = detail
        self._emit(event, who)
        return self._free(resource, agent, "exempt", "exempt")

    def _apply_operator(self, decision: Dict[str, Any], resource: str, weight: int, path: str, *,
                        who: Dict[str, Any], agent: Optional[str]) -> Optional[GateResult]:
        """``None`` for charge: the gate's own decision follows."""
        if decision["action"] == "block":
            return self._forbid(resource, weight, "blocked by merchant policy (operator rule)", who=who,
                                agent=agent, event_detail=decision["detail"])
        if decision["action"] == "allow":
            return self._serve_exempt(resource, weight, path, who=who, agent=agent, detail=decision["detail"])
        return None

    # ── the decision ────────────────────────────────────────────────────────

    def decide(self, req: GateRequest) -> Optional[GateResult]:
        """``None`` means this gate does not cover the path (routes mode only)."""
        seen: Dict[str, Any] = {}
        try:
            result = self._decide(req, seen)
        except Exception:
            self._tally(req, seen.get("who"), "error")
            raise
        self._tally(req, seen.get("who"), _outcome(result))
        # Every answer from a shadow gate says so — a served call as much as a
        # would-be refusal — so a site owner, and the AiFinPay site check, can
        # tell "gate installed, observing" from "no gate" on a 200.
        if result is not None and result.ok and self.mode == "shadow":
            result.headers = {**result.headers, HEADER_MODE: "shadow"}
        return result

    def _tally(self, req: GateRequest, who: Optional[Dict[str, Any]], outcome: str) -> None:
        """In memory and synchronous: the sender posts on its own thread, outside this request."""
        if not self._traffic:
            return
        try:
            if edge_counted(req.header(HEADER_EDGE_COUNTED)):
                return
            caller = who or classify_agent(req)
            extra = {}
            if self.country_header:
                extra["country"] = req.header(self.country_header)
            if self.network_header:
                extra["network"] = req.header(self.network_header)
            for sender in self._traffic:
                sender.record(str(req.path or "/"), caller["ua_class"], caller["operator"], outcome, self.mode,
                              charge_of(self.should_charge), **extra)
        except Exception:  # noqa: BLE001 — counting never fails a request
            pass

    def _decide(self, req: GateRequest, seen: Dict[str, Any]) -> Optional[GateResult]:
        path, ambiguous = inspect_path(req.path, case_sensitive=self.case_sensitive)
        # An origin may read this path differently from the gate, so no price is
        # safe to quote. A reader still gets the page.
        if ambiguous and self.mode == "enforce" and not self.resource and self._charges(req):
            return GateResult(False, 400, _json_headers(), body={
                "error": "noncanonical_path", "detail": "this path means different things to different servers",
            })
        # Who the request says it is: normalised values, never the raw
        # User-Agent, IP or headers. Upgraded to verified only once the receipt
        # checks out — a User-Agent or AIFP-Agent-Id header is a claim.
        who = classify_agent(req)
        seen["who"] = who
        if self.routes is not None:
            route = self.route_for(path, getattr(req, "method", None))
            if route is None:
                return None
            resource, tier = route.pattern, route.tier
            weight = route.weight or weight_for_tier(tier)
            scope_path = path  # a receipt names a real path; "/api/*" is not one
            # A page priced as the one before an escaped mark is bought as that page.
            if not pattern_covers(spelled_as_path(route.pattern, case_sensitive=self.case_sensitive), path):
                scope_path = before_mark(path, case_sensitive=self.case_sensitive) or path
        else:
            route = None
            # An unregistered path is quoted as the agent asked for it: its payer compares the 402 with its own URL.
            asked = re.split(r"[?#]", str(req.path), maxsplit=1)[0] or "/"
            resource, tier, weight = (self.resource or asked), self.tier, self.mount_weight
            scope_path = spelled_as_path(self.resource or path, case_sensitive=self.case_sensitive)
        agent_header = req.header("AIFP-Agent-Id")

        # Explicitly free route: no metering, no batch spend.
        if route is not None and not route.paywall:
            if not self._allowed({"path": path, "resource": resource, "weight": weight,
                                  "agent": agent_header, "receipt_id": None}):
                return self._forbid(resource, weight, "blocked by merchant policy", who=who, agent=agent_header)
            # Not a paid admission: the ingest counts a plain serve as one, and a reader is never reported.
            self._emit({"kind": "serve", "resource": resource, "weight": weight, "agent": agent_header, "exempt": True}, who)
            return self._free(resource, agent_header, "open", "off")

        # The merchant's operator rules: allow / charge / block per operator, as
        # saved on the dashboard. Decided on what the request CLAIMS to be — a
        # User-Agent, an AIFP-Agent-Id — with one exception: when a
        # verified_only rule would answer differently once this request's
        # receipt verifies, the decision waits for verification, where
        # ``verified`` is settled. ``charge`` falls through to everything below,
        # so a policy with no rules changes nothing.
        operator_policy = self._operator_policy()
        claimed = decide_operator(operator_policy, who)
        once_verified = (decide_operator(operator_policy, {**who, "verified": True})
                         if req.header("AIFP-Receipt") else claimed)
        operator_pending = (claimed["action"] != once_verified["action"]
                            or claimed["matched"] != once_verified["matched"])
        if not operator_pending:
            decided = self._apply_operator(claimed, resource, weight, path, who=who, agent=agent_header)
            if decided is not None:
                return decided

        # WHO pays — before the missing-receipt challenge, or a human reader
        # would meet the 402.
        if not self._charges(req):
            return self._serve_exempt(resource, weight, path, who=who, agent=agent_header)

        token = req.header("AIFP-Receipt")
        if not token:
            return self._challenge(resource, weight, tier, who=who, agent=agent_header, req=req)

        kind, payload = self.verify(token)
        if kind != "ok":
            # The receipt did not verify, so the caller is what it claimed and a
            # pending operator decision is taken on the claim — before the
            # receipt's own refusal, which is the lesser statement.
            if operator_pending:
                decided = self._apply_operator(claimed, resource, weight, path, who=who, agent=agent_header)
                if decided is not None:
                    return decided
            if kind == "expired":
                return self._challenge(resource, weight, tier, DETAIL_RECEIPT_EXPIRED, who=who, agent=agent_header,
                                       req=req)
            if kind == "jwks_unavailable":
                # Fail CLOSED: failing open would make a paid API free for the
                # length of an AiFinPay outage.
                self._emit({"kind": "meter_error", "resource": resource, "weight": weight, "detail": payload}, who)
                return self._refuse(resource, weight, GateResult(False, 503, _json_headers(**{"Retry-After": "30"}), body={
                    "error": "AIFP-503-METER",
                    "detail": "receipt verification is temporarily unavailable — retry shortly",
                }), agent_header)
            return self._forbid(resource, weight, DETAIL_VERIFY_FAILED, who=who, agent=agent_header)

        # Signature, issuer and audience verified: an AIFP agent, proven. What
        # follows — a refusal, an exhausted batch, a serve — reports verified.
        who = {"operator": "aifinpay", "ua_class": "aifp_agent", "verified": True}
        seen["who"] = who
        # A verified_only rule now has its answer. An allow here is served free
        # without spending the receipt: the merchant said this caller does not pay.
        if operator_pending:
            decided = self._apply_operator(once_verified, resource, weight, path, who=who,
                                           agent=payload.get("sub"))
            if decided is not None:
                return decided

        # A valid signature is not a licence to spend: only quota receipts buy
        # calls. Allow-list, so a token kind added later is refused today.
        typ = payload.get("typ_aifp")
        if typ is not None and typ != "quota":
            return self._forbid(
                resource, weight, f'receipt type "{typ}" is not spendable — this endpoint needs a quota receipt',
                who=who, agent=agent_header,
            )
        receipt_id = payload.get("receipt_id")
        if not isinstance(receipt_id, str) or receipt_id == "":
            return self._forbid(resource, weight, "receipt carries no receipt_id and cannot be metered", who=who, agent=agent_header)

        # A test site takes test receipts and a live site live ones, whatever the signature says.
        network = self.network_mode() if callable(self.network_mode) else self.network_mode
        if network and ("test" if payload.get("network_mode") == "test" else "live") != network:
            return self._forbid(resource, weight, "receipt was paid on another network than this site charges on",
                                who=who, agent=agent_header)
        # A site that has not said it is a test site is treated as live for a test receipt.
        if not network and payload.get("network_mode") == "test":
            return self._forbid(resource, weight,
                                "receipt was paid on a test network; this site has not said it is a test site",
                                who=who, agent=agent_header)

        bought = payload.get("resource")
        if isinstance(bought, str):
            bought = spelled_as_path(bought, case_sensitive=self.case_sensitive)
        if not scope_covers(payload.get("scope"), bought, scope_path):
            return self._forbid(
                resource, weight,
                f"receipt is scoped to {payload.get('resource')} ({payload.get('scope') or 'exact'}), not {scope_path}",
                who=who, agent=agent_header,
            )

        sub = payload.get("sub")
        payer = payload.get("payer") if payload.get("payer") is not None else sub
        if (self.require_agent_match and agent_header and isinstance(payer, str) and payer
                and _payer_key(payer, payload.get("chain")) != _payer_key(agent_header, payload.get("chain"))):
            return self._forbid(resource, weight, "AIFP-Agent-Id does not match the receipt subject", who=who, agent=agent_header)

        if not self._allowed({"path": path, "resource": resource, "weight": weight,
                              "agent": sub, "receipt_id": receipt_id}):
            return self._forbid(resource, weight, "blocked by merchant policy", who=who, agent=agent_header)

        # Limit in billing units; a legacy request `quota` converts at the tier
        # weight it was priced for.
        if payload.get("unit_quota") is not None:
            limit = _number(payload["unit_quota"])
        else:
            quota = _number(payload.get("quota"))
            limit = (quota if quota == quota and quota != 0 else 1) * weight_for_tier(payload.get("tier"))
        # Stricter than the Node gate: a non-numeric quota compares false with
        # everything, so "used > limit" would never refuse and the batch would
        # never run out.
        if not (limit == limit and math.isfinite(limit)) or limit <= 0:
            return self._forbid(resource, weight, "receipt carries no usable unit_quota", who=who, agent=agent_header)
        # The counter dies with the receipt — never later, never earlier. The
        # receipt lives until the verifier stops accepting it, exp plus the clock
        # tolerance; a counter ending at exp let a spent batch start again from
        # zero inside that window.
        ttl_ms = max(1000, int((payload["exp"] + self.verify.tolerance) * 1000 - self._now() * 1000))

        wants_replay_check = self.replay == "always" or (self.replay == "auto" and limit <= 1)
        nonce = payload.get("nonce")
        if wants_replay_check and (not isinstance(nonce, str) or nonce == ""):
            return self._forbid(resource, weight, "single-use receipt carries no nonce", who=who, agent=agent_header)

        # The licence the receipt was bought under goes out with what it unlocked.
        lic = receipt_license(payload.get("lic"))
        licensed = license_headers(self.api_base or DEFAULT_API_BASE, self.merchant_id, lic)
        with_lic = {"license": lic} if lic else {}

        # A shadow site promises not to touch money: the receipt is verified and
        # reported, and nothing is spent.
        if self.mode == "shadow":
            self._emit({"kind": "serve", "resource": resource, "weight": weight, "agent": sub, "receipt_id": receipt_id}, who)
            return GateResult(True, 200, {"Cache-Control": NO_STORE, **licensed}, aifp={
                "agent": sub, "receipt_id": receipt_id, "resource": resource, "weight": 0,
                "unit_quota": _int_if_whole(limit), "used": 0, "remaining": _int_if_whole(limit), "mode": "shadow",
                **with_lic,
            })

        nonce_key: Optional[str] = None
        if wants_replay_check:
            nonce_key = f"{self.key_prefix}nonce:{nonce}"
            try:
                seen = self.store.incr_by(nonce_key, 1, ttl_ms)
            except Exception as e:  # noqa: BLE001
                return self._store_failure(e, resource, weight, payload, limit, who=who, agent=agent_header)
            if seen > 1:
                return self._forbid(resource, weight, "receipt already spent (single-use)", who=who, agent=agent_header)

        used_key = f"{self.key_prefix}used:{receipt_id}"
        try:
            used = self.store.incr_by(used_key, weight, ttl_ms)
        except Exception as e:  # noqa: BLE001
            # The nonce is recorded but nothing was metered. Closed, the agent is
            # told to retry — which a burned nonce would refuse as already spent.
            # Open, the call is served, so the nonce stays spent.
            if self.on_store_error != "open":
                self._undo(nonce_key, 1)
            return self._store_failure(e, resource, weight, payload, limit, who=who, agent=agent_header)

        # Post-increment compare: whichever request crosses the limit is the one
        # refused, exactly once. The refused call then takes back its own
        # increment (and nonce), so the units that remain stay spendable by a
        # call that fits. Only refused increments are undone, so the units
        # served can never exceed the limit.
        if used > limit:
            self._undo(used_key, weight)
            self._undo(nonce_key, 1)
            return self._challenge(resource, weight, tier, DETAIL_QUOTA_EXHAUSTED, who=who, agent=agent_header,
                                   req=req)

        remaining = _int_if_whole(limit - used)
        self._emit({"kind": "serve", "resource": resource, "weight": weight, "agent": sub, "receipt_id": receipt_id,
                    "remaining": remaining}, who)
        return GateResult(True, 200, {HEADER_QUOTA_REMAINING: str(remaining), "Cache-Control": NO_STORE, **licensed}, aifp={
            "agent": sub, "receipt_id": receipt_id, "resource": resource, "weight": weight,
            "unit_quota": _int_if_whole(limit), "used": used, "remaining": remaining, "mode": "paid",
            **with_lic,
        })

    def _store_failure(self, e: Exception, resource: str, weight: int, payload: Dict[str, Any],
                       limit: float, *, who: Dict[str, Any], agent: Optional[str] = None) -> GateResult:
        self._emit({"kind": "meter_error", "resource": resource, "weight": weight, "detail": str(e)}, who)
        if self.on_store_error == "open":
            # Availability chosen over metering: served and NOT counted.
            lic = receipt_license(payload.get("lic"))
            headers = {"AIFP-Meter": "degraded", "Cache-Control": NO_STORE,
                       **license_headers(self.api_base or DEFAULT_API_BASE, self.merchant_id, lic)}
            return GateResult(True, 200, headers, aifp={
                "agent": payload.get("sub"), "receipt_id": payload["receipt_id"], "resource": resource,
                "weight": weight, "unit_quota": _int_if_whole(limit), "used": 0,
                "remaining": _int_if_whole(limit), "mode": "paid", **({"license": lic} if lic else {}),
            })
        return self._refuse(resource, weight, GateResult(False, 503, _json_headers(**{"Retry-After": "5"}), body={
            "error": "AIFP-503-METER", "detail": "quota store unavailable — retry shortly",
        }), agent)

    def refund(self, aifp: Dict[str, Any]) -> None:
        """Give back the units a call consumed after the handler failed. Best effort."""
        if not aifp or aifp.get("mode") != "paid" or aifp.get("weight", 0) <= 0:
            return
        self._undo(f"{self.key_prefix}used:{aifp['receipt_id']}", aifp["weight"])

    def _undo(self, key: Optional[str], by: int) -> None:
        """Take back an increment that bought nothing. Best effort: a store
        without decr_by, or one failing right now, keeps the increment."""
        decr = getattr(self.store, "decr_by", None)
        if key is None or decr is None:
            return
        try:
            decr(key, by)
        except Exception:  # noqa: BLE001
            pass


_REFUSALS = {402: "challenged", 403: "blocked", 503: "error"}


def _outcome(result: Optional[GateResult]) -> str:
    """The decision, whatever the mode: shadow reports the refusal it served past."""
    if result is None:
        return "served"
    if not result.ok:
        return _REFUSALS.get(result.status, "blocked")
    aifp = result.aifp or {}
    if aifp.get("shadow"):
        return _REFUSALS.get(aifp["shadow"].get("status"), "blocked")
    if aifp.get("mode") == "paid" or (aifp.get("mode") == "shadow" and aifp.get("receipt_id")):
        return "paid"
    return "served"


def _number(v: Any) -> float:
    """JavaScript Number(): the meter compares like the Node gate does."""
    if isinstance(v, bool):
        return float(v)
    if isinstance(v, (int, float)):
        return v
    try:
        n = float(str(v).strip() or 0)
    except ValueError:
        return math.nan
    return n


def _int_if_whole(v: float):
    return int(v) if isinstance(v, float) and v.is_integer() else v
