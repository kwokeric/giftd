"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { copy } from "@/lib/copy";
import { OCCASION_OPTIONS, defaultOccasion } from "@/lib/occasion";
import type { GiftKind, PlanStep, SignedGift, TurnResponse } from "@/lib/schemas";
import { impliedAnswer } from "@/lib/implied";
import { DEFAULT_LENGTH, MAX_ANSWERS, MIN_LENGTH, nextPlanned, planSequence, sharpenTo } from "@/lib/plan-walk";
import { OCCASIONS } from "@/lib/types";
import type { Answer, Occasion, PublicQuestion, Relationship } from "@/lib/types";
import { PhraseLoader } from "./loaders";
import { ArrowIcon, BackIcon, CheckIcon, ChevronDownIcon, GiftCard, GiftTiles, Header, RetryIcon, SCREEN, ShareIcon } from "./ui";

type View =
  | { kind: "landing" }
  | {
      kind: "question";
      question: PublicQuestion;
      index: number;
      pickedId?: string;
      busy?: boolean;
      /** The next screen, shown once the unpicked answers have left. */
      then?: { next: View; afterMs: number };
    }
  | { kind: "thinking" }
  | {
      kind: "result";
      resultId: string;
      gifts: SignedGift[];
      rejected: string[];
      rerolling: GiftKind | null;
      rerollError: GiftKind | null;
      /** Share link id for these exact gifts; cleared when a gift is swapped. */
      shareId: string | null;
    }
  | { kind: "error"; message: string; answers: Answer[] };
type ResultView = Extract<View, { kind: "result" }>;
/** Picks the user chose to sharpen: the results, and how many answers they came from. */
type Checkpoint = { view: ResultView; at: number };

function errorMessage(status: number): string {
  if (status === 429) return copy.errors.rateLimited;
  if (status === 502) return copy.errors.failed;
  return copy.errors.generic;
}

const noopSubscribe = () => () => {};

/** `/?occasion=wedding&help=1` is the "ask someone who knows them better" link. Client-only. */
function urlParam(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name);
}
const urlOccasion = (): Occasion | null => {
  const o = urlParam("occasion");
  return (OCCASIONS as readonly string[]).includes(o ?? "") ? (o as Occasion) : null;
};

/** Native share sheet when there is one (phones), otherwise copy to the clipboard. */
async function shareLink(url: string, text: string): Promise<"shared" | "copied" | "cancelled" | "failed"> {
  if (navigator.share) {
    try {
      await navigator.share({ text, url });
      return "shared";
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return "cancelled";
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    return "copied";
  } catch {
    return "failed";
  }
}

// ---------------------------------------------------------------------------
// Progress is saved to sessionStorage so a refresh (or a quick trip to Amazon) doesn't
// lose the quiz. Only settled screens are saved: a question waiting for an answer, or results.
// ---------------------------------------------------------------------------

const STORAGE_KEY = "giftd:quiz";

/** The big button at the end of the results. */
const endButton =
  "glass flex min-h-13 w-full items-center justify-center gap-2 rounded-[20px] px-4 text-[15px] font-extrabold disabled:opacity-60";

type Saved = {
  v: 3;
  occasion: Occasion;
  answers: Answer[];
  /** The questions the AI planned from who and age (null until then). */
  plan: PlanStep[] | null;
  /** Which who/age answers the plan was made for (see planKey). */
  planKey?: string;
  /** The question shown for each answer, so Back can return to it. */
  history: PublicQuestion[];
  view: Extract<View, { kind: "question" | "result" }>;
  /** How many questions the user chose (MIN_LENGTH to MAX_ANSWERS). */
  length?: number;
  /** Picks shown before the user chose to sharpen them, so Back can return to them. */
  checkpoint?: Checkpoint | null;
};

let savedCache: Saved | null | undefined;

function readSaved(): Saved | null {
  if (savedCache === undefined) {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as Saved) : null;
      const ok =
        parsed?.v === 3 &&
        Array.isArray(parsed.answers) &&
        Array.isArray(parsed.history) &&
        (parsed.view?.kind === "question" || parsed.view?.kind === "result");
      savedCache = ok ? parsed : null;
    } catch {
      savedCache = null;
    }
  }
  return savedCache;
}

function writeSaved(saved: Saved | null) {
  try {
    if (saved) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable (private mode, blocked); the quiz still works without it.
  }
}

export default function Quiz({ openers }: { openers: PublicQuestion[] }) {
  // The page is prerendered, so saved progress can only be read on the client. The key swap
  // remounts the quiz with the saved state once it's available.
  const saved = useSyncExternalStore(noopSubscribe, readSaved, () => null);
  return <QuizFlow key={saved ? "restored" : "fresh"} openers={openers} saved={saved} />;
}

function QuizFlow({ openers, saved }: { openers: PublicQuestion[]; saved: Saved | null }) {
  // The calendar default is also client-only (null on the server).
  const calendarDefault = useSyncExternalStore(noopSubscribe, () => urlOccasion() ?? defaultOccasion(), () => null);
  const askedForHelp = useSyncExternalStore(noopSubscribe, () => urlParam("help") === "1", () => false);
  const [picked, setPicked] = useState<Occasion | null>(saved?.occasion ?? null);
  const occasion: Occasion = picked ?? calendarDefault ?? "birthday";
  const [shareStatus, setShareStatus] = useState<"idle" | "busy" | "error">("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Answer[]>(saved?.answers ?? []);
  const [history, setHistory] = useState<PublicQuestion[]>(saved?.history ?? []);
  // The question plan, keyed by the who/age answers it was made for. It's requested as soon as
  // those are in, so it loads while the user picks a budget. steps is null while it's on its way.
  const [planState, setPlanState] = useState<PlanState | null>(
    saved?.plan && saved.planKey ? { key: saved.planKey, steps: saved.plan } : null,
  );
  // Set when the budget is answered before the plan has arrived: show the first planned
  // question as soon as it lands (but not before the exit animation is done).
  const [waiting, setWaiting] = useState<{ key: string; answers: Answer[]; afterMs: number; exitDone?: boolean } | null>(
    null,
  );
  const [view, setView] = useState<View>(saved?.view ?? { kind: "landing" });
  const [length, setLength] = useState<number>(saved?.length ?? DEFAULT_LENGTH);
  const [checkpoint, setCheckpoint] = useState<Checkpoint | null>(saved?.checkpoint?.view ? saved.checkpoint : null);
  // The question-count sheet: the length being picked while it's open, null when closed.
  const [lengthDraft, setLengthDraft] = useState<number | null>(null);
  const plan = planState && planState.key === planKey(occasion, answers) ? planState.steps : null;

  // Mark the exit animation as played...
  const waitMs = waiting && !waiting.exitDone ? waiting.afterMs : null;
  useEffect(() => {
    if (waitMs === null) return;
    const t = setTimeout(() => setWaiting((w) => (w ? { ...w, exitDone: true } : w)), waitMs);
    return () => clearTimeout(t);
  }, [waitMs]);
  // ...then move on once the plan is here too.
  useEffect(() => {
    if (!waiting?.exitDone || planState?.key !== waiting.key || (!planState.steps && !planState.failed)) return;
    const { steps, failed } = planState;
    const t = setTimeout(() => {
      setWaiting(null);
      const first = steps && nextPlanned(steps, waiting.answers);
      if (first) setView({ kind: "question", question: first, index: waiting.answers.length + 1 });
      // The server never sends an empty plan; if it somehow did, show the retry screen.
      else setView({ kind: "error", message: failed ? errorMessage(failed) : copy.errors.generic, answers: waiting.answers });
    });
    return () => clearTimeout(t);
  }, [waiting, planState]);
  // Show the next known question once the exit animation has played.
  const then = view.kind === "question" ? view.then : undefined;
  useEffect(() => {
    if (!then) return;
    const t = setTimeout(() => setView(then.next), then.afterMs);
    return () => clearTimeout(t);
  }, [then]);

  // Saved progress is cleared only by start() and restart(), never here: on first load the fresh
  // landing screen renders before the saved copy is read, and must not wipe it.
  useEffect(() => {
    const base = { v: 3 as const, occasion, answers, plan, planKey: planState?.key, history, length, checkpoint };
    if (view.kind === "question" && !view.busy) writeSaved({ ...base, view });
    else if (view.kind === "result") writeSaved({ ...base, view: { ...view, rerolling: null, rerollError: null } });
  }, [view, answers, history, plan, planState, occasion, length, checkpoint]);

  async function postTurn(body: object): Promise<TurnResponse | { error: number }> {
    try {
      const res = await fetch("/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) return { error: res.status };
      return (await res.json()) as TurnResponse;
    } catch {
      return { error: 0 };
    }
  }

  /**
   * The first of the two calls in a quiz: plan the questions from the occasion, who and age.
   * Fired as soon as those are in, so it loads while the user picks a budget. Does nothing if
   * the plan for these answers is already here or on its way.
   */
  function requestPlan(a: Answer[]) {
    const key = planKey(occasion, a);
    if (planState?.key === key && !planState.failed) return;
    setPlanState({ key, steps: null });
    void postTurn({ occasion, answers: a.slice(0, PLAN_OPENERS), mode: "plan" }).then((data) => {
      const next: PlanState =
        "error" in data || data.type !== "plan"
          ? { key, steps: null, failed: "error" in data ? data.error || -1 : 500 }
          : { key, steps: data.steps };
      // Ignore a plan for answers the user has since changed.
      setPlanState((p) => (p?.key === key ? next : p));
    });
  }

  /** Budget answered: show the first planned question, waiting for the plan if it's still coming. */
  function afterBudget(current: Extract<View, { kind: "question" }>, next: Answer[], pickedId: string, afterMs: number) {
    const key = planKey(occasion, next);
    const first = planState?.key === key && planState.steps ? nextPlanned(planState.steps, next) : null;
    if (first) {
      setView({ ...current, pickedId, busy: true, then: { next: { kind: "question", question: first, index: next.length + 1 }, afterMs } });
      return;
    }
    requestPlan(next);
    setView({ ...current, pickedId, busy: true });
    setWaiting({ key, answers: next, afterMs });
  }

  /** The second call: after the last planned question, pick the gifts. */
  async function fetchResult(nextAnswers: Answer[]) {
    const data = await postTurn({ occasion, answers: nextAnswers, mode: "result" });
    if ("error" in data) {
      setView({ kind: "error", message: errorMessage(data.error), answers: nextAnswers });
    } else if (data.type === "result") {
      setCheckpoint(null);
      setView({
        kind: "result",
        resultId: data.resultId,
        gifts: data.gifts,
        rejected: [],
        rerolling: null,
        rerollError: null,
        shareId: null,
      });
    }
  }

  // Openers the occasion already answers (e.g. Mother's Day → who and age) are filled in
  // silently and never shown.
  const isImplied = (a: Answer, position: number) =>
    position < openers.length && impliedAnswer(occasion, a.questionId) !== undefined;
  const impliedCount = openers.filter((q) => impliedAnswer(occasion, q.id)).length;
  /**
   * Answers the whole quiz will have: the openers plus the plan (and the follow-ups the answers
   * unlocked so far). Before there's a plan, the most it could be.
   */
  const planTotal = Math.min(openers.length + (plan ? planSequence(plan, answers).length : MAX_ANSWERS), MAX_ANSWERS);
  /** Questions the user will see in the length they chose (skipped openers don't count). */
  const totalShown = Math.min(planTotal, length) - impliedCount;
  /** On the results: how many more questions sharpening them would ask (0 = nothing to offer). */
  const sharpenCount = Math.max(Math.min(sharpenTo(answers.length) ?? 0, planTotal) - answers.length, 0);
  /** Position among the questions the user actually sees (skipped openers before it don't count). */
  const shownIndex = (index: number) =>
    index - openers.slice(0, index - 1).filter((q) => impliedAnswer(occasion, q.id)).length;

  /** Appends answers for any upcoming openers the occasion already answers. */
  function fillImplied(list: Answer[], hist: PublicQuestion[]) {
    const a = [...list];
    const h = [...hist];
    while (a.length < openers.length) {
      const q = openers[a.length];
      const implied = impliedAnswer(occasion, q.id);
      if (!implied) break;
      a.push({ questionId: q.id, optionId: implied.optionId });
      h.push(q);
    }
    return { a, h };
  }

  function start() {
    writeSaved(null);
    // length is what the wheel on the landing screen shows.
    setCheckpoint(null);
    const { a, h } = fillImplied([], []);
    setAnswers(a);
    setHistory(h);
    // Mother's/Father's Day already know who and age: start planning right away.
    if (a.length >= PLAN_OPENERS) requestPlan(a);
    setView({ kind: "question", question: openers[a.length], index: a.length + 1 });
  }

  function answer(questionId: string, optionId: string) {
    if (view.kind !== "question" || view.busy) return;
    const { a: next, h } = fillImplied([...answers, { questionId, optionId }], [...history, view.question]);
    setAnswers(next);
    setHistory(h);
    if (next.length === PLAN_OPENERS) requestPlan(next);
    // Every answer plays the same exit: the unpicked answers cascade out around the pick.
    // Openers and planned questions are already known, so they show as soon as it finishes.
    const afterMs = leaveDuration(visibleOptions(view.question, answers).length - 1);
    if (next.length === openers.length) return afterBudget(view, next, optionId, afterMs);
    const upcoming = next.length < openers.length ? openers[next.length] : plan ? nextPlanned(plan, next) : null;
    // Stop at the length the user chose (they can sharpen the picks from there).
    if (upcoming && next.length < length) {
      setView({ ...view, pickedId: optionId, busy: true, then: { next: { kind: "question", question: upcoming, index: next.length + 1 }, afterMs } });
      return;
    }
    // Last question: pick the gifts. The answers leave as usual, then the status lines
    // run until the gifts arrive (if they arrive first, they replace this screen directly).
    setView({ ...view, pickedId: optionId, busy: true, then: { next: { kind: "thinking" }, afterMs } });
    void fetchResult(next);
  }

  /** Return to the previous question with its old answer highlighted; tapping any answer moves on. */
  function back() {
    if (view.kind !== "question" || view.busy) return;
    // From the first question after sharpening, back goes to the picks it came from.
    if (checkpoint && answers.length === checkpoint.at) {
      setLength(checkpoint.at);
      setView(checkpoint.view);
      return;
    }
    // Step over answers the occasion filled in: the user never saw those questions.
    let a = answers;
    let h = history;
    while (a.length > 0 && isImplied(a[a.length - 1], a.length - 1)) {
      a = a.slice(0, -1);
      h = h.slice(0, -1);
    }
    if (a.length === 0) {
      writeSaved(null);
      setView({ kind: "landing" });
      return;
    }
    setAnswers(a.slice(0, -1));
    setHistory(h.slice(0, -1));
    setView({ kind: "question", question: h[h.length - 1], index: a.length, pickedId: a[a.length - 1].optionId });
  }

  function retry(failedAnswers: Answer[]) {
    setView({ kind: "thinking" });
    if (failedAnswers.length === openers.length) {
      // The plan failed: ask again and carry on once it's here.
      requestPlan(failedAnswers);
      setWaiting({ key: planKey(occasion, failedAnswers), answers: failedAnswers, afterMs: 0 });
    } else void fetchResult(failedAnswers);
  }

  async function notIt(kind: GiftKind) {
    if (view.kind !== "result" || view.rerolling) return;
    const current = view;
    const gift = current.gifts.find((g) => g.kind === kind)!;
    const rejected = [...current.rejected, gift.name].slice(-10);
    setView({ ...current, rerolling: kind, rerollError: null });

    const data = await postTurn({
      occasion,
      answers,
      mode: "reroll",
      rerollKind: kind,
      keep: current.gifts.filter((g) => g.kind !== kind),
      rejected,
    });

    if ("error" in data || data.type !== "result" || data.gifts.length !== 1) {
      setView({ ...current, rerolling: null, rerollError: kind });
      return;
    }
    setView({
      ...current,
      gifts: current.gifts.map((g) => (g.kind === kind ? data.gifts[0] : g)),
      rejected,
      rerolling: null,
      rerollError: null,
      shareId: null,
    });
  }

  /** From the results: keep these picks (for Back) and ask a few more questions. */
  function sharpen() {
    const longer = sharpenTo(answers.length);
    if (view.kind !== "result" || !plan || !longer) return;
    const first = nextPlanned(plan, answers);
    if (!first) return;
    setCheckpoint({ view: { ...view, rerolling: null, rerollError: null }, at: answers.length });
    setLength(longer);
    setView({ kind: "question", question: first, index: answers.length + 1 });
  }

  function flash(message: string) {
    setNotice(message);
    setTimeout(() => setNotice((n) => (n === message ? null : n)), 2500);
  }

  async function shareResult() {
    if (view.kind !== "result" || shareStatus === "busy") return;
    const current = view;
    let id = current.shareId;
    if (!id) {
      setShareStatus("busy");
      try {
        const res = await fetch("/api/share", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ occasion, answers, gifts: current.gifts }),
        });
        if (!res.ok) throw new Error(String(res.status));
        id = ((await res.json()) as { id: string }).id;
      } catch {
        setShareStatus("error");
        return;
      }
      setShareStatus("idle");
      const newId = id;
      // Remember the link only if no pick was swapped while it was being made.
      setView((v) => (v.kind === "result" && v.gifts === current.gifts ? { ...v, shareId: newId } : v));
    }
    const outcome = await shareLink(`${window.location.origin}/r/${id}`, copy.shareText);
    if (outcome === "copied") flash(copy.shareCopied);
    if (outcome === "failed") setShareStatus("error");
  }

  async function shareApp() {
    const outcome = await shareLink(`${window.location.origin}/`, copy.shareAppText);
    if (outcome === "copied") flash(copy.shareAppCopied);
  }

  function restart() {
    writeSaved(null);
    setAnswers([]);
    setHistory([]);
    setPlanState(null);
    setWaiting(null);
    setLength(DEFAULT_LENGTH);
    setCheckpoint(null);
    setLengthDraft(null);
    setView({ kind: "landing" });
  }

  return (
    <main className={SCREEN}>
      {view.kind === "landing" && (
        <section className="screen-in flex flex-1 flex-col">
          <Header />
          {askedForHelp ? (
            <p className="mt-16 text-base font-bold text-kicker">{copy.helpBanner}</p>
          ) : null}
          <h1
            className={`${askedForHelp ? "mt-3" : "mt-24"} text-[56px] leading-[0.98] font-extrabold tracking-[-0.045em]`}
          >
            {copy.tagline}
          </h1>
          {/* "in [6] questions": scroll the number for a longer, sharper quiz. */}
          <div className="mt-1 flex items-center gap-2.5 text-[22px] font-bold tracking-[-0.02em] text-muted">
            <span>{copy.lengthIn}</span>
            <LengthWheel value={length} min={MIN_LENGTH} onChange={setLength} />
          </div>
          <p className="mt-8 text-sm font-semibold text-muted">{copy.occasionPrompt}</p>
          <div className="mt-3.5 flex flex-wrap gap-2">
            {OCCASION_OPTIONS.map((o) => {
              const on = occasion === o.id;
              return (
                <button
                  key={o.id}
                  onClick={() => setPicked(o.id)}
                  aria-pressed={on}
                  className={`min-h-11 rounded-full px-4 text-[15px] font-semibold transition-colors ${
                    on ? "border border-transparent bg-solid text-solid-fg" : "glass"
                  }`}
                >
                  {o.label}
                </button>
              );
            })}
          </div>
          <button
            onClick={start}
            className="mt-auto flex min-h-16 items-center justify-center gap-2.5 rounded-[20px] bg-solid text-lg font-extrabold text-solid-fg transition-transform active:scale-[0.99]"
          >
            {copy.start}
            <ArrowIcon />
          </button>
        </section>
      )}

      {view.kind === "question" && (() => {
        const options = visibleOptions(view.question, answers);
        // Long answer lists get a tighter layout so they still fit on a phone screen.
        const compact = options.length > 5;
        // No screen fade here: the header stays put between questions; only the question and
        // its answers animate in.
        return (
        <section key={view.question.id} className="flex flex-1 flex-col">
          <Header
            left={
              <button
                onClick={back}
                disabled={view.busy}
                aria-label={copy.back}
                className="glass -ml-1 flex size-10 items-center justify-center rounded-full transition-opacity disabled:opacity-50"
              >
                <BackIcon />
              </button>
            }
            right={
              // The counter doubles as the way to ask more (or fewer) questions.
              <button
                onClick={() => setLengthDraft(length)}
                disabled={view.busy}
                aria-haspopup="dialog"
                aria-label={`${copy.progress(shownIndex(view.index), totalShown)}. ${copy.changeLength}`}
                className="glass flex min-w-[5.75rem] items-center justify-center gap-1 rounded-full py-2 pr-2.5 pl-3.5 text-sm font-semibold tabular-nums"
              >
                {copy.progress(shownIndex(view.index), totalShown)}
                <ChevronDownIcon />
              </button>
            }
          />
          <Progress index={shownIndex(view.index)} total={totalShown} />
          <h1
            className={`${view.busy ? "question-leave" : "question-enter"} mt-8 ${compact ? "text-[32px]" : "text-[38px]"} leading-[1.08] font-extrabold tracking-[-0.035em]`}
            style={view.busy ? ({ "--leave": `${view.then?.afterMs ?? leaveDuration(options.length - 1)}ms` } as CSSProperties) : undefined}
          >
            {view.question.text}
          </h1>
          <div className={`mt-auto flex flex-col pt-6 ${compact ? "gap-2" : "gap-3"}`}>
            {options.map((o, i) => {
              const on = view.pickedId === o.id;
              // After a pick, the other answers leave one after another, top to bottom.
              const leaveOrder = options.filter((x) => x.id !== view.pickedId).findIndex((x) => x.id === o.id);
              return (
                <button
                  key={o.id}
                  onClick={() => answer(view.question.id, o.id)}
                  disabled={view.busy}
                  className={`flex items-center justify-between gap-3 rounded-[20px] px-[22px] text-left text-base transition ${
                    compact ? "min-h-[52px] py-2" : "min-h-16 py-3"
                  } ${
                    on ? "border border-transparent bg-solid font-semibold text-solid-fg" : "glass font-semibold"
                  } ${view.busy ? (on ? "answer-wait" : "answer-leave") : "answer-enter"}`}
                  style={
                    view.busy
                      ? on
                        ? undefined
                        : ({ "--i": leaveOrder, "--step": `${leaveStep(options.length - 1)}ms` } as CSSProperties)
                      : ({ "--i": i } as CSSProperties)
                  }
                >
                  <span className="flex items-center gap-3">
                    {o.emoji && (
                      <span aria-hidden="true" className="w-7 shrink-0 text-center text-xl leading-none">
                        {o.emoji}
                      </span>
                    )}
                    {o.label}
                  </span>
                  {/* Always takes its space, so picking an answer never re-wraps the text */}
                  <span className={on ? "" : "invisible"}>
                    <CheckIcon />
                  </span>
                </button>
              );
            })}
          </div>
          <LengthSheet
            value={lengthDraft}
            // A length already reached can't be picked: those questions are behind them.
            minLength={Math.max(MIN_LENGTH, view.index)}
            onChange={setLengthDraft}
            onDone={() => {
              if (lengthDraft !== null) setLength(lengthDraft);
              setLengthDraft(null);
            }}
            onCancel={() => setLengthDraft(null)}
          />
          {/* No visible loading text: the leaving answers are the loading state. */}
          <p aria-live="polite" className="sr-only">
            {view.busy ? copy.thinking : ""}
          </p>
        </section>
        );
      })()}

      {view.kind === "thinking" && (
        <section className="screen-in flex flex-1 flex-col">
          <Header />
          <div className="m-auto">
            <PhraseLoader />
          </div>
          <p aria-live="polite" className="sr-only">
            {copy.thinking}
          </p>
        </section>
      )}

      {view.kind === "result" && (
        <section className="screen-in flex flex-1 flex-col">
          <Header
            right={
              <div className="flex items-center gap-2">
                {/* The app itself, no picks attached: for friends who are just as stuck. */}
                <button onClick={() => void shareApp()} className="glass flex items-center gap-1.5 rounded-full px-3.5 py-2 text-sm font-semibold">
                  <ShareIcon />
                  {copy.shareApp}
                </button>
                <button onClick={restart} className="glass flex items-center gap-1.5 rounded-full px-3.5 py-2 text-sm font-semibold">
                  <RetryIcon />
                  {copy.restart}
                </button>
              </div>
            }
          />
          <h1 className="mt-5 mb-3.5 text-[26px] leading-[1.1] font-extrabold tracking-[-0.035em]">
            {copy.resultTitle}
          </h1>
          <GiftTiles>
            {view.gifts.map((g, i) => (
              <GiftCard
                key={g.kind}
                gift={g}
                big={i === 0}
                busy={view.rerolling === g.kind}
                onNotIt={() => void notIt(g.kind)}
                notItDisabled={view.rerolling !== null}
                error={
                  view.rerollError === g.kind && (
                    <p role="alert" className="mb-2 text-xs font-semibold text-[#ffc4e1]">
                      {copy.rerollFailed}
                    </p>
                  )
                }
              />
            ))}
          </GiftTiles>
          {sharpenCount > 0 ? (
            // Shorter quiz than the longest: offer a few more questions to sharpen the picks.
            <div className="glass mt-4 flex flex-col gap-2.5 rounded-[22px] p-3.5">
              <p className="mx-1 text-sm font-semibold text-body">{copy.sharpenPrompt(sharpenCount)}</p>
              <div className="flex gap-2">
                <button
                  onClick={sharpen}
                  disabled={view.rerolling !== null}
                  className="flex min-h-13 flex-1 items-center justify-center gap-2 rounded-2xl bg-solid px-4 text-[15px] font-extrabold text-solid-fg transition-transform active:scale-[0.99] disabled:opacity-60"
                >
                  {copy.sharpen}
                  <ArrowIcon />
                </button>
                <button
                  onClick={() => void shareResult()}
                  disabled={shareStatus === "busy" || view.rerolling !== null}
                  aria-label={shareStatus === "busy" ? copy.sharing : copy.share}
                  className="glass flex size-13 shrink-0 items-center justify-center rounded-2xl disabled:opacity-60"
                >
                  <ShareIcon />
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-4">
              <button
                onClick={() => void shareResult()}
                disabled={shareStatus === "busy" || view.rerolling !== null}
                className={endButton}
              >
                <ShareIcon />
                {shareStatus === "busy" ? copy.sharing : copy.share}
              </button>
            </div>
          )}
          <p aria-live="polite" className="mt-2 h-5 text-center text-sm font-semibold text-kicker">
            {shareStatus === "error" ? copy.shareFailed : notice}
          </p>
        </section>
      )}

      {view.kind === "error" && (
        <section className="screen-in flex flex-1 flex-col">
          <Header />
          <div className="m-auto flex flex-col items-center text-center">
            <p role="alert" className="mb-6 text-lg font-semibold">
              {view.message}
            </p>
            <button
              onClick={() => retry(view.answers)}
              className="min-h-12 rounded-[20px] bg-solid px-6 font-extrabold text-solid-fg"
            >
              {copy.retry}
            </button>
            <button onClick={restart} className="mt-3 min-h-11 px-4 text-sm font-semibold text-muted">
              {copy.restart}
            </button>
          </div>
        </section>
      )}
    </main>
  );
}

type PlanState = { key: string; steps: PlanStep[] | null; failed?: number };

/** Openers the plan is made from: everything before the budget (who and age). */
const PLAN_OPENERS = 2;
/** Identifies the answers a plan was made for; a new who or age needs a new plan. */
function planKey(occasion: Occasion, answers: Answer[]): string {
  return JSON.stringify([occasion, answers.slice(0, PLAN_OPENERS).map((x) => x.optionId)]);
}

/** The question's answers minus any hidden for who it's for (no "bedtime" for a partner). */
function visibleOptions(question: PublicQuestion, answers: Answer[]) {
  const relationship = answers.find((a) => a.questionId === "relationship")?.optionId;
  return question.options.filter((o) => !relationship || !o.hideFor?.includes(relationship as Relationship));
}

// The answer exit: each unpicked answer leaves LEAVE_STEP ms after the one above it, and takes
// LEAVE_MS to go. Long lists stagger faster so the exit never drags past ~0.75s.
const LEAVE_MS = 420;
const LEAVE_STEP = 80;
const LEAVE_MAX_STAGGER = 320;
function leaveStep(leavers: number): number {
  return leavers > 1 ? Math.min(LEAVE_STEP, LEAVE_MAX_STAGGER / (leavers - 1)) : 0;
}
/** How long to wait before showing the next question, so the whole exit is seen. */
function leaveDuration(leavers: number): number {
  if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return 150;
  return LEAVE_MS + leaveStep(leavers) * Math.max(leavers - 1, 0);
}

function Progress({ index, total }: { index: number; total: number }) {
  return (
    <div
      role="progressbar"
      aria-label="Quiz progress"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={index}
      className="mt-5 h-1 overflow-hidden rounded-full bg-track"
    >
      <div className="h-full rounded-full bg-bar transition-[width] duration-300" style={{ width: `${(index / total) * 100}%` }} />
    </div>
  );
}

/**
 * Bottom sheet for picking how many questions to answer: more questions, sharper picks. Opened
 * from the question counter. value is the length being picked, or null when closed.
 */
function LengthSheet({
  value,
  minLength,
  onChange,
  onDone,
  onCancel,
}: {
  value: number | null;
  minLength: number;
  onChange: (length: number) => void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const open = value !== null;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby="length-title"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      // A tap on the dimmed backdrop lands on the dialog itself: close without changing anything.
      onClick={(e) => e.target === e.currentTarget && onCancel()}
      className="sheet fixed inset-x-0 top-auto bottom-0 mx-auto w-full max-w-md rounded-t-[28px] p-0 text-foreground"
    >
      <div className="flex flex-col gap-3 px-6 pt-3 pb-[max(2rem,calc(env(safe-area-inset-bottom)+1rem))]">
        <div aria-hidden="true" className="h-1.5 w-10 self-center rounded-full bg-track" />
        <h2 id="length-title" className="mt-2 mb-1 text-[22px] leading-tight font-extrabold tracking-[-0.02em]">
          {copy.lengthTitle}
        </h2>
        <div className="flex items-center justify-center gap-2.5 text-lg font-bold text-muted">
          {/* Mounted only while open: the wheel needs to be visible to scroll to its value. */}
          {open && <LengthWheel value={value} min={minLength} onChange={onChange} />}
        </div>
        <button
          onClick={onDone}
          className="mt-1.5 min-h-13 rounded-[20px] bg-solid text-[15px] font-extrabold text-solid-fg transition-transform active:scale-[0.99]"
        >
          {copy.done}
        </button>
      </div>
    </dialog>
  );
}

/** Height of one number in the length wheel, in px (the wheel shows three). */
const WHEEL_ITEM = 36;
const TOAST_MS = 1400;
/** The numbers above and below show only while scrolling, and hide this long after it stops. */
const WHEEL_IDLE_MS = 500;

/**
 * "[6] questions": a number you scroll (or arrow-key) from min to MAX_ANSWERS, snapping to each.
 * Landing on a named length (Quick, Sharper, Spot on!) shows its name in a small toast. At rest
 * only the chosen number shows, with carets above and below it; the other numbers replace them
 * while scrolling.
 */
function LengthWheel({ value, min, onChange }: { value: number; min: number; onChange: (n: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [toast, setToast] = useState<{ name: string; key: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [scrolling, setScrolling] = useState(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Set while the wheel moves itself to its starting value, so that doesn't count as scrolling.
  const settling = useRef(false);
  const nums = Array.from({ length: MAX_ANSWERS - min + 1 }, (_, i) => min + i);
  const clamped = Math.min(Math.max(value, min), MAX_ANSWERS);

  /** Scrolls the wheel so n is in the middle (onScroll then reports it). */
  const scrollTo = (n: number, smooth: boolean) => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!smooth && el.scrollTop !== (n - min) * WHEEL_ITEM) settling.current = true;
    el.scrollTo({ top: (n - min) * WHEEL_ITEM, behavior: smooth && !reduce ? "smooth" : "auto" });
  };
  // Start on the current value. A frame later, so a wheel in a just-opened sheet is visible.
  useEffect(() => {
    const raf = requestAnimationFrame(() => scrollTo(clamped, false));
    return () => cancelAnimationFrame(raf);
    // Only on mount: after that the scroll position is the source of truth.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      clearTimeout(idleTimer.current);
    },
    [],
  );

  function onScroll() {
    const el = ref.current;
    if (!el) return;
    if (settling.current) {
      settling.current = false;
      return;
    }
    setScrolling(true);
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setScrolling(false), WHEEL_IDLE_MS);
    const n = Math.min(Math.max(min + Math.round(el.scrollTop / WHEEL_ITEM), min), MAX_ANSWERS);
    if (n === clamped) return;
    onChange(n);
    const name = copy.lengthNames[n];
    if (name) {
      clearTimeout(timer.current);
      setToast({ name, key: Date.now() });
      timer.current = setTimeout(() => setToast(null), TOAST_MS);
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    const next =
      e.key === "ArrowUp" ? clamped - 1 : e.key === "ArrowDown" ? clamped + 1 : e.key === "Home" ? min : e.key === "End" ? MAX_ANSWERS : null;
    if (next === null) return;
    e.preventDefault();
    scrollTo(Math.min(Math.max(next, min), MAX_ANSWERS), true);
  }

  return (
    <>
      <div className="relative w-12 shrink-0" style={{ height: WHEEL_ITEM * 3 }}>
        <div aria-hidden="true" className="wheel-mark glass absolute inset-x-0 rounded-xl" style={{ top: WHEEL_ITEM, height: WHEEL_ITEM }} />
        {/* Carets hint that it scrolls (only toward numbers that exist); hidden while scrolling. */}
        {(["up", "down"] as const).map((dir) => (
          <span
            key={dir}
            aria-hidden="true"
            className={`pointer-events-none absolute inset-x-0 flex justify-center text-muted transition-opacity duration-200 ${
              scrolling || (dir === "up" ? clamped <= min : clamped >= MAX_ANSWERS) ? "opacity-0" : ""
            } ${dir === "up" ? "rotate-180" : ""}`}
            style={dir === "up" ? { top: WHEEL_ITEM - 18 } : { top: WHEEL_ITEM * 2 + 4 }}
          >
            <ChevronDownIcon />
          </span>
        ))}
        <div
          ref={ref}
          role="spinbutton"
          tabIndex={0}
          aria-label={copy.lengthLabel}
          aria-valuemin={min}
          aria-valuemax={MAX_ANSWERS}
          aria-valuenow={clamped}
          aria-valuetext={`${clamped} ${copy.lengthUnit}`}
          onScroll={onScroll}
          onKeyDown={onKeyDown}
          className="wheel relative h-full snap-y snap-mandatory overflow-y-scroll rounded-xl text-center"
        >
          <div style={{ height: WHEEL_ITEM }} />
          {nums.map((n) => (
            <div
              key={n}
              onClick={() => scrollTo(n, true)}
              className={`snap-center text-[26px] font-extrabold tabular-nums transition-[color,opacity] duration-200 ${
                n === clamped ? "text-foreground" : `text-muted ${scrolling ? "" : "opacity-0"}`
              }`}
              style={{ height: WHEEL_ITEM, lineHeight: `${WHEEL_ITEM}px` }}
            >
              {n}
            </div>
          ))}
          <div style={{ height: WHEEL_ITEM }} />
        </div>
      </div>
      <span>{copy.lengthUnit}</span>
      {/* Takes no width, so the toast never shifts the row (the sheet centers it). */}
      <span aria-live="polite" className="relative w-0 self-center">
        {toast && (
          <span key={toast.key} className="length-toast absolute top-1/2 left-0 -translate-y-1/2 rounded-full whitespace-nowrap bg-solid px-3 py-1 text-sm font-extrabold tracking-normal text-solid-fg">
            {toast.name}
          </span>
        )}
      </span>
    </>
  );
}
