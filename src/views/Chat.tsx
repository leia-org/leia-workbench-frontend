import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { UserCircleIcon, SparklesIcon, XMarkIcon } from "@heroicons/react/24/solid";
import {
  ChatBubbleLeftRightIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
  MicrophoneIcon,
  PencilSquareIcon,
  PhotoIcon,
} from "@heroicons/react/24/outline";
import axios from "axios";
import { scrollUtils, mobileUtils, touchUtils } from "../lib/utils";
import type { RubricEvaluationResult } from "../components/RubricEvaluationView";
import { useRealtimeAudio } from "../hooks/useRealtimeAudio";
import { useLukeToken } from "../hooks/useLukeAudio";
import { AudioControls } from "../components/AudioControls";
import { ChatMarkdown } from "../components/ChatMarkdown";
import type { StageProgress } from "../components/ContinueStage";
import { ActivityProgress, type ActivityStagePhase, type ActivityProgressProps } from "../components/ActivityProgress";
import { ActivityCompletion, ActivityEvaluation, ActivityScreen, ActivityScrollCard, ConversationViewerLink } from "../components/ActivityScreen";
import { LiveTranscriptionNotice } from "../components/LiveTranscriptionNotice";
import InfographicViewer, {
  type InfographicViewerHandle,
} from "../components/InfographicViewer";
import { LukeAudioWidget } from "../components/LukeAudioWidget";
import { PersonaAvatar } from "../components/PersonaAvatar";
import { SessionTimer } from "../components/SessionTimer";
import { buildLeiaInfographicPaths, buildOriginalAvatarPath } from "../lib/avatar";
import {
  VoiceModeWithWidgets,
  findCatalogEntry,
  useWidgetsContext,
  type WidgetDefinition,
} from "../widgets";
import type { FrontendTool } from "@leia-org/luke-client";
import NotesWidget from "../widgets/NotesWidget";
import PreviousConversationWidget from "../widgets/PreviousConversationWidget";
import PreviousSubmittedSolutionWidget from "../widgets/PreviousSubmittedSolutionWidget";
import { postTestRun } from "../lib/testRuns";
import { sessionEvents, testRunEventInput } from "../lib/sessionEvents";
import { useSessionEvents } from "../hooks/useSessionEvents";
import { SESSION_EVENTS_CONSENT_NOTICE, dataUsageObservation } from "../lib/dataUsage";
import type { TestRunReport } from "../widgets/codeEditor/testRunReport";

// Bridge component: registered inside a WidgetsProvider, syncs the live
// tools registry to a ref owned by the parent so non-hook code (form
// submit handlers, tool round-trip loops) can read it on demand without
// having to be re-rendered when the set changes.
const ToolsBridge: React.FC<{
  onTools: (tools: Record<string, FrontendTool>) => void;
}> = ({ onTools }) => {
  const { tools } = useWidgetsContext();
  useEffect(() => {
    onTools(tools as Record<string, FrontendTool>);
  }, [tools, onTools]);
  return null;
};

const TypingAnimation = () => (
  <div className="flex items-center space-x-1.5">
    <div
      className="w-2 h-2 bg-gray-300 rounded-full animate-bounce"
      style={{ animationDuration: "0.6s" }}
    ></div>
    <div
      className="w-2 h-2 bg-gray-300 rounded-full animate-bounce"
      style={{ animationDuration: "0.6s", animationDelay: "0.2s" }}
    ></div>
    <div
      className="w-2 h-2 bg-gray-300 rounded-full animate-bounce"
      style={{ animationDuration: "0.6s", animationDelay: "0.4s" }}
    ></div>
  </div>
);

type SseEventHandler = (event: string, data: unknown) => void | Promise<void>;

const consumeSseResponse = async (
  response: Response,
  onEvent: SseEventHandler,
) => {
  if (!response.body) throw new Error("The conversation stream is unavailable");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const consumeBlock = async (block: string) => {
    if (!block || block.startsWith(":")) return;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;

    const rawData = dataLines.join("\n");
    let data: unknown = rawData;
    try {
      data = JSON.parse(rawData);
    } catch {
      // Plain-text SSE payloads remain valid and are passed through unchanged.
    }
    await onEvent(event, data);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        await consumeBlock(block);
        boundary = buffer.indexOf("\n\n");
      }
      if (done) break;
    }
    if (buffer.trim()) await consumeBlock(buffer.trim());
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
};

const getString = (value: unknown): string => {
  return typeof value === "string" ? value.trim() : "";
};

const extractPersonaSpec = (value: unknown): Record<string, unknown> => {
  const leia = value as
    | {
        leia?: {
          spec?: {
            persona?: {
              spec?: Record<string, unknown>;
            };
          };
        };
      }
    | null
    | undefined;

  return leia?.leia?.spec?.persona?.spec || {};
};

const extractLeiaResourceIds = (
  value: unknown,
): { leiaId: string; personaId: string; problemId: string } => {
  const leiaEntry = value as
    | {
        id?: unknown;
        leia?: {
          id?: unknown;
          spec?: {
            persona?: {
              id?: unknown;
            };
            problem?: {
              id?: unknown;
            };
          };
        };
      }
    | null
    | undefined;

  return {
    leiaId: getString(leiaEntry?.leia?.id ?? leiaEntry?.id),
    personaId: getString(leiaEntry?.leia?.spec?.persona?.id),
    problemId: getString(leiaEntry?.leia?.spec?.problem?.id),
  };
};

interface Message {
  text: string;
  timestamp: Date | string;
  isLeia: boolean;
  id?: string; // Agregar ID único para anclas
  sequence?: number;
  senderType?: "participant" | "agent" | "system";
  senderId?: string;
  senderName?: string;
  recipientIds?: string[];
  turnId?: string;
}

interface Exercise {
  description: string;
}

interface Configuration {
  mode: string;
  askSolution: boolean;
  evaluateSolution: boolean;
  evaluationMode?: "none" | "classic" | "rubric";
  showSolution?: boolean;
  data: {
    messages?: Message[];
    link?: string;
  };
}

interface Replication {
  name: string;
  duration: number;
  isActive: boolean;
  isRepeatable: boolean;
  code: string;
  form: string;
}

interface DataUsageConfig {
  dataUsageConsentRequired: boolean;
  dataUsageConsentMessage: string;
  conversationAutomatedRemoval: boolean;
}

interface SessionDataUsage {
  config: DataUsageConfig;
  consentStatus: "pending" | "accepted" | "declined" | "not_required";
  decidedAt: string | null;
  automatedRemovalApplied: boolean;
}

interface ConversationDynamicsState {
  canFinish: boolean;
  leiaSpeaksFirst?: { enabled: boolean; completed: boolean };
  stoppingCondition: { enabled: boolean; satisfied: boolean };
}

interface Session {
  stage?: StageProgress;
  stagePlan?: ActivityStagePhase[];
  previousConversation?: {
    enabled: boolean;
    stageNumber: number;
    availability: "chat" | "editor" | "both";
  };
  previousSubmittedSolution?: {
    enabled: boolean;
    stageNumber: number;
    availability: "chat" | "editor" | "both";
  };
  runId?: string;
  conversationDynamics?: ConversationDynamicsState;
  id?: string;
  isTest: boolean;
  startedAt: string;
  finishedAt: string | null | undefined;
  isRunnerInitialized: boolean;
  result: string | null | undefined;
  evaluation: string | null | undefined;
  evaluationMode?: "none" | "classic" | "rubric" | null;
  rubricEvaluation?: RubricEvaluationResult | null;
  score: number | null | undefined;
  spectateUrl?: string | null;
  dataUsage?: SessionDataUsage | null;
}

type WidgetConfig = {
  widgetType: string;
  slot?: "left" | "right" | "main";
  params?: Record<string, unknown>;
  tools?: Array<unknown>;
};

type ChatLukeConfig = {
  provider: string;
  voice: string;
  widgets?: WidgetConfig[];
};

type StudentInfographic = {
  src: string;
  fallbackSrc?: string | null;
  fallbackSources?: string[];
};

type MultiLeiaActor = {
  id: string;
  name: string;
  avatar?: string | null;
  leiaId?: string | null;
  personaId?: string | null;
};

type MultiLeiaPayload = {
  enabled: true;
  actors: MultiLeiaActor[];
  orchestration: {
    maxInternalTurns: number;
    openingLeiaId: string | null;
    problemLeiaId: string | null;
  };
  state?: {
    status?: string;
    lastSequence?: number;
    nextActorId?: string | null;
    lastPartial?: {
      turnId: string;
      actorId: string;
      actorName: string;
      timestamp: string;
    } | null;
  } | null;
};

type LeiaSessionPayload = {
  testRunsEnabled?: boolean;
  eventsEnabled?: boolean;
  lukeConfig?: Partial<ChatLukeConfig> | null;
  infographic?: StudentInfographic | null;
  leia?: {
    spec?: {
      problem?: {
        spec?: {
          widgets?: WidgetConfig[];
        };
      };
    };
  };
};

const DEFAULT_LUKE_CONFIG = {
  provider: "gemini",
  voice: "Puck",
} satisfies Pick<ChatLukeConfig, "provider" | "voice">;

const getRequestErrorMessage = (error: unknown) =>
  axios.isAxiosError(error)
    ? error.response?.data?.error || error.response?.data?.message || "An unexpected error occurred"
    : "An unexpected error occurred";

function getProblemWidgets(leia: LeiaSessionPayload | undefined): WidgetConfig[] {
  const widgets = leia?.leia?.spec?.problem?.spec?.widgets;
  return Array.isArray(widgets) ? widgets : [];
}

export const Chat = () => {
  const { sessionId } = useParams();
  return <ChatSession key={sessionId} />;
};

const ChatSession = () => {
  const navigate = useNavigate();
  const { sessionId } = useParams();
  const [messages, setMessages] = useState<Message[]>([]);
  const [newMessageText, setNewMessageText] = useState("");
  const [loading, setLoading] = useState(true);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [concluding, setConcluding] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exercise, setExercise] = useState<Exercise | null>(null);
  const [configuration, setConfiguration] = useState<Configuration | null>(
    null,
  );
  const [replication, setReplication] = useState<Replication | null>(null);
  const introStorageKey = `workbench:stage-started:${sessionId}`;
  const [showStageIntro, setShowStageIntro] = useState(
    () => sessionStorage.getItem(introStorageKey) !== "true",
  );
  const [showInstructions, setShowInstructions] = useState(false);
  const [finishedOnTimeout, setFinishedOnTimeout] = useState(false);
  const [chatEvaluation, setChatEvaluation] = useState<{
    evaluation?: string | null;
    rubricEvaluation?: RubricEvaluationResult | null;
  } | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [showTooltip, setShowTooltip] = useState(true);
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [hasNewMessages, setHasNewMessages] = useState(false);
  const [failedMessage, setFailedMessage] = useState<string | null>(null);
  const [retryingMessage, setRetryingMessage] = useState(false);
  const [audioMode, setAudioMode] = useState<"text" | "audio" | "luke">("text");
  const [testRunsEnabled, setTestRunsEnabled] = useState(false);
  const [eventsEnabled, setEventsEnabled] = useState(false);
  const [lukeConfig, setLukeConfig] = useState<ChatLukeConfig | null>(null);
  const [studentInfographic, setStudentInfographic] =
    useState<StudentInfographic | null>(null);
  const [multiLeia, setMultiLeia] = useState<MultiLeiaPayload | null>(null);
  const [leiaName, setLeiaName] = useState<string | null>(null);
  const [personaAvatar, setPersonaAvatar] = useState<string | null>(null);
  const [personaAvatarFallbackSrc, setPersonaAvatarFallbackSrc] = useState<
    string | null
  >(null);
  const [hideAudioTranscription, setHideAudioTranscription] = useState(false);
  const [requiresConversationForNextStage, setRequiresConversationForNextStage] =
    useState(false);
  const [dataUsageConsentSubmitting, setDataUsageConsentSubmitting] =
    useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [showPreviousConversation, setShowPreviousConversation] = useState(false);
  const [showPreviousSubmittedSolution, setShowPreviousSubmittedSolution] = useState(false);
  const chatMessagesRef = useRef<HTMLDivElement>(null);
  const finishPending = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const studentInfographicViewerRef =
    useRef<InfographicViewerHandle | null>(null);
  const lastLeiaMessageRef = useRef<HTMLDivElement>(null);
  const nudgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Live mirror of the widget-registered tools. handleSubmit reads it on
  // each turn without re-binding, and the tool round-trip loop uses it to
  // execute calls coming back from the model.
  const toolsRef = useRef<Record<string, FrontendTool>>({});
  const handleToolsSync = useCallback((t: Record<string, FrontendTool>) => {
    toolsRef.current = t;
  }, []);

  // Every execution of the code editor's tests (student button or LEIA tool)
  // is stored for the instructor. Kept stable so the widget definitions below
  // are not rebuilt on every render.
  const handleTestRun = useCallback(
    (report: TestRunReport) => {
      if (!sessionId) return;
      if (eventsEnabled) {
        sessionEvents.track(sessionId, testRunEventInput(report));
        return;
      }
      void postTestRun(sessionId, report);
    },
    [sessionId, eventsEnabled],
  );

  // Resolve the configured widgets against the local catalog once per
  // lukeConfig change. Same shape used in luke mode and text mode.
  const widgetDefs = useMemo<WidgetDefinition[]>(() => {
    const list = lukeConfig?.widgets ?? [];
    return list
      .map((w) => {
        const entry = findCatalogEntry(w.widgetType);
        if (!entry) return null;
        const slot = w.slot === "left" ? "left" : "right";
        const props: Record<string, unknown> = {};
        if (w.params) props.params = w.params;
        if (testRunsEnabled && w.widgetType === "codeEditor") props.onTestRun = handleTestRun;
        return {
          id: `${w.widgetType}-${slot}`,
          slot,
          Component: entry.Component,
          props: Object.keys(props).length > 0 ? props : undefined,
        } as WidgetDefinition;
      })
      .filter((w): w is WidgetDefinition => w !== null);
  }, [lukeConfig, handleTestRun, testRunsEnabled]);

  // Text mode renders an extra side panel that hosts the same widgets
  // luke mode mounts. The panel is what registers the tool functions in
  // the WidgetsProvider, so without it the tools payload would be empty.
  const hasTextWidgets =
    audioMode !== "luke" &&
    audioMode !== "audio" &&
    configuration?.mode !== "transcription" &&
    widgetDefs.length > 0;
  const hasStudentInfographic = Boolean(studentInfographic?.src);
  const widgetHasLeftSlot = widgetDefs.some((w) => w.slot === "left");
  const widgetHasRightSlot = widgetDefs.some((w) => w.slot === "right");
  // Which sides we need to make room for. The chat column carves out the
  // same half (left or right) that the panel occupies, otherwise the
  // panel sits on top of the messages.
  const hasLeftSidePanel = hasTextWidgets && widgetHasLeftSlot;
  const hasRightSidePanel = hasTextWidgets && widgetHasRightSlot;
  const [tooltipMessage, setTooltipMessage] = useState<string | null>(null);
  const [sessionTime, setSessionTime] = useState<number | null>(null);
  const multiLeiaActors = useMemo(
    () => new Map((multiLeia?.actors || []).map((actor) => [actor.id, actor])),
    [multiLeia],
  );
  const typingActorId =
    multiLeia?.state?.nextActorId || multiLeia?.orchestration.openingLeiaId;
  const typingActor = typingActorId
    ? multiLeiaActors.get(typingActorId)
    : multiLeia?.actors[0];
  const typingAvatar = typingActor?.avatar || personaAvatar;
  const typingAvatarFallback = typingActor
    ? buildOriginalAvatarPath("personas", typingActor.personaId || "") ||
      buildOriginalAvatarPath("leias", typingActor.leiaId || "")
    : personaAvatarFallbackSrc;
  const { pending: dataUsageConsentPending, observe: observeSession } =
    dataUsageObservation(session);

  // Interaction events (test runs, clipboard, leaving the page) are only
  // recorded when the backend offers them, and never before the student has
  // answered the consent or after the session has ended. The clipboard and
  // the page are only watched when the activity asks for consent and the
  // student accepted; otherwise only test runs are sent.
  useSessionEvents(sessionId, {
    enabled: eventsEnabled && !dataUsageConsentPending && !session?.finishedAt,
    view: "chat",
    observe: observeSession,
  });

  const openingPending = session?.conversationDynamics?.leiaSpeaksFirst?.enabled === true &&
    session.conversationDynamics.leiaSpeaksFirst.completed !== true && !messages.some((message) => message.isLeia);
  const conversationClosed = session?.conversationDynamics?.stoppingCondition.enabled === true &&
    session.conversationDynamics.stoppingCondition.satisfied === true;
  const canConnectAudio = !showStageIntro && !dataUsageConsentPending && !session?.finishedAt;
  // Luke starts its greeting after the first microphone frame confirms that
  // client audio is ready. Muting while openingPending would prevent that
  // frame forever, so openingPending must not mute Luke.
  const lukeForceMute = showInstructions || dataUsageConsentPending || conversationClosed;
  const hasConversationDynamics = Boolean(session?.conversationDynamics);
  const canFinishConversation = session?.conversationDynamics?.canFinish !== false;
  useEffect(() => {
    if (!sessionId || !hasConversationDynamics || session?.finishedAt ||
        (!openingPending && canFinishConversation)) return;
    let disposed = false;
    const refresh = async () => {
      try {
        const { data } = await axios.get<ConversationDynamicsState>(
          `${import.meta.env.VITE_APP_BACKEND}/api/v1/interactions/${sessionId}/conversation-dynamics`);
        if (!disposed && openingPending && data.leiaSpeaksFirst?.completed) {
          const snapshot = await axios.get(`${import.meta.env.VITE_APP_BACKEND}/api/v1/interactions/${sessionId}`);
          if (!disposed && Array.isArray(snapshot.data.messages)) setMessages(snapshot.data.messages);
        }
        if (!disposed) setSession((previous) => previous ? { ...previous, conversationDynamics: data } : previous);
      } catch (error) { console.error("Failed to refresh conversation dynamics:", error); }
    };
    const interval = window.setInterval(refresh, 3000);
    return () => { disposed = true; window.clearInterval(interval); };
  }, [sessionId, hasConversationDynamics, canFinishConversation, session?.finishedAt, openingPending]);

  const handleTranscriptComplete = useCallback(
    (
      transcript: string,
      isLeia: boolean,
      timestamp: Date,
      sequence: number,
    ) => {
      const newMessage: Message = {
        text: transcript,
        timestamp: timestamp,
        isLeia,
        id: generateMessageId(),
        sequence: sequence,
      };
      setMessages((prev) => {
        const updated = [...prev, newMessage];

        return updated.sort((a, b) => {
          if (a.sequence !== undefined && b.sequence !== undefined) {
            return a.sequence - b.sequence;
          }
          return (
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
          );
        });
      });
    },
    [],
  );

  const handleAudioError = useCallback((error: Error) => {
    console.error("Audio error:", error);
    setLoadError(error.message);
  }, []);

  const realtimeAudio = useRealtimeAudio({
    sessionId: sessionId || "",
    enabled: audioMode === "audio" && canConnectAudio,
    forceMute: showInstructions || dataUsageConsentPending || conversationClosed,
    onTranscriptComplete: handleTranscriptComplete,
    onError: handleAudioError,
  });

  const lukeToken = useLukeToken({
    sessionId: sessionId || "",
    enabled: audioMode === "luke" && canConnectAudio,
    onError: handleAudioError,
  });

  // Función mejorada para scroll automático usando utilidades
  const scrollToBottom = useCallback((smooth = true) => {
    scrollUtils.scrollToBottom(chatMessagesRef, smooth);
  }, []);

  // Función para scroll a un mensaje específico de Leia
  const scrollToLeiaMessage = useCallback((messageId: string) => {
    scrollUtils.scrollToElement(`message-${messageId}`, {
      behavior: "smooth",
      block: "center" as ScrollLogicalPosition,
    });
  }, []);

  // Función para generar ID único para mensajes
  const generateMessageId = () => {
    return `msg-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  };

  // Función para copiar texto al input
  const copyToInput = (text: string) => {
    setNewMessageText(text);
    setShowTooltip(false);
    inputRef.current?.focus();
  };

  // Función para reenviar mensaje fallido
  const retryFailedMessage = async () => {
    if (!failedMessage || retryingMessage || conversationClosed) return;

    setRetryingMessage(true);

    // Primero remover el mensaje de error
    setMessages((prev) => prev.slice(0, -1));

    setSendingMessage(true);

    // Limpiar el mensaje fallido ya que estamos reintentando
    setFailedMessage(null);

    try {
      const leiaMessages = await runMessageTurn(failedMessage);
      if (leiaMessages.length > 0) {
        setMessages((prev) => [...prev, ...leiaMessages]);
      }
    } catch {
      // Si falla de nuevo, guardar el mensaje fallido y mostrar error
      setFailedMessage(failedMessage);
      setMessages((prev) => [
        ...prev,
        {
          text: "This message is taking longer than usual.",
          timestamp: new Date(),
          isLeia: true,
          id: generateMessageId(),
        },
      ]);
    } finally {
      setSendingMessage(false);
      setRetryingMessage(false);
    }
  };

  const handleTextareaResize = useCallback(() => {
    const textarea = inputRef.current;
    if (textarea) {
      textarea.style.height = "auto";
      const newHeight = Math.min(textarea.scrollHeight, 150);
      textarea.style.height = `${newHeight}px`;
    }
  }, []);

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setNewMessageText(e.target.value);
    handleTextareaResize();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const loadData = useCallback(async (signal: AbortSignal) => {
    try {
      const response = await axios.get(
        `${import.meta.env.VITE_APP_BACKEND}/api/v1/interactions/${sessionId}`,
        { signal },
      );

      if (!signal.aborted && response.status === 200) {
        setMultiLeia(response.data.multiLeia || null);
        const personaSpec = extractPersonaSpec(response.data.leia);
        setExercise(response.data.leia.leia.spec.problem.spec);
        setConfiguration(response.data.leia.configuration);
        const durationSeconds = response.data.replication?.duration;
        if (typeof durationSeconds === "number" && durationSeconds > 0) {
          setSessionTime(durationSeconds / 60);
        }
        setLeiaName(
          getString(personaSpec.firstName) ||
            getString(personaSpec.fullName) ||
            null,
        );
        setPersonaAvatar(getString(personaSpec.avatar) || null);
        const resourceIds = extractLeiaResourceIds(response.data.leia);
        setPersonaAvatarFallbackSrc(
          buildOriginalAvatarPath("personas", resourceIds.personaId) ||
            buildOriginalAvatarPath("leias", resourceIds.leiaId) ||
            null,
        );
        setReplication(response.data.replication);
        setSession(response.data.session);
        setTooltipMessage(
          response.data.leia.leia.spec.behaviour.spec.tooltip || null,
        );
        if (response.data.session.stage && localStorage.getItem("sessionId") !== response.data.session.id) {
          localStorage.removeItem("mermaid_code");
        }
        localStorage.setItem("sessionId", response.data.session.id);
        if (response.data.session.runId) {
          localStorage.setItem("runId", response.data.session.runId);
        } else {
          localStorage.removeItem("runId");
        }
        localStorage.setItem(
          "showReferenceSolution",
          JSON.stringify(response.data.leia?.showReferenceSolution ?? true),
        );
        setRequiresConversationForNextStage(
          Boolean(response.data.leia?.requiresConversationForNextStage),
        );
        localStorage.setItem(
          "exercise",
          JSON.stringify(response.data.leia.leia.spec.problem.spec),
        );
        localStorage.setItem(
          "configuration",
          JSON.stringify(response.data.leia.configuration),
        );
        localStorage.setItem(
          "replication",
          JSON.stringify(response.data.replication),
        );
        localStorage.setItem("session", JSON.stringify(response.data.session));
        // /edit does not load the LEIA payload: it reads the flag from here.
        localStorage.setItem(
          "eventsEnabled",
          JSON.stringify(response.data.leia?.eventsEnabled === true),
        );
        console.log("session", response.data.session);

        if (response.data.leia?.audioMode === "realtime") {
          console.log("Audio mode detected, switching to audio interface");
          setAudioMode("audio");
        } else if (response.data.leia?.audioMode === "luke") {
          console.log("Luke audio mode detected");
          setAudioMode("luke");
        }
        // Widgets authored in Designer live on problem.spec.widgets. Older
        // replications may still carry them under lukeConfig.widgets, so use
        // the problem definition first and keep the runner config as fallback.
        const responseLeia = response.data.leia as LeiaSessionPayload | undefined;
        const infographic = responseLeia?.infographic;
        setStudentInfographic(
          infographic?.src
            ? {
                src: infographic.src,
                fallbackSrc:
                  infographic.fallbackSrc ||
                  buildLeiaInfographicPaths(resourceIds.leiaId, "infographic")[0],
                fallbackSources: [
                  ...(infographic.fallbackSources || []),
                  ...buildLeiaInfographicPaths(resourceIds.leiaId, "infographic"),
                ],
              }
            : null,
        );
        const problemWidgets = getProblemWidgets(responseLeia);
        setTestRunsEnabled(responseLeia?.testRunsEnabled === true);
        setEventsEnabled(responseLeia?.eventsEnabled === true);
        const runnerLukeConfig = responseLeia?.lukeConfig ?? null;
        const runnerWidgets = Array.isArray(runnerLukeConfig?.widgets)
          ? runnerLukeConfig.widgets
          : [];
        const widgets = problemWidgets.length > 0 ? problemWidgets : runnerWidgets;
        if (runnerLukeConfig || widgets.length > 0) {
          setLukeConfig({
            provider: runnerLukeConfig?.provider ?? DEFAULT_LUKE_CONFIG.provider,
            voice: runnerLukeConfig?.voice ?? DEFAULT_LUKE_CONFIG.voice,
            widgets,
          });
        } else {
          setLukeConfig(null);
        }
        if (response.data.leia?.hideAudioTranscription !== undefined) {
          setHideAudioTranscription(Boolean(response.data.leia.hideAudioTranscription));
        }
        let messages = response.data.messages;

        if (
          response.data.leia.configuration?.mode === "transcription" &&
          response.data.leia.configuration?.data?.messages
        ) {
          messages = response.data.leia.configuration.data.messages;
        }

        const sortedMessages = messages
          .sort(
            (a: Message, b: Message) =>
              new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
          )
          .map((msg: Message) => ({
            ...msg,
            id: msg.id || generateMessageId(),
          }));
        setMessages(sortedMessages);
      }
    } catch (error: unknown) {
      if (!signal.aborted) setLoadError(getRequestErrorMessage(error));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  // Mejorar la experiencia móvil al cargar el componente
  useEffect(() => {
    // Habilitar scroll suave en iOS
    touchUtils.enableSmoothScroll();

    // Prevenir zoom en inputs
    const preventZoom = (e: TouchEvent) => touchUtils.preventZoom(e);
    document.addEventListener("touchstart", preventZoom, { passive: false });

    return () => {
      document.removeEventListener("touchstart", preventZoom);
    };
  }, []);

  // Scroll automático cuando aparece una nueva respuesta de Leia
  useEffect(() => {
    if (messages.length > 0 && messages[messages.length - 1].isLeia) {
      const lastMessage = messages[messages.length - 1];
      if (lastMessage.id) {
        // Pequeño delay para asegurar que el DOM se ha actualizado
        const timer = setTimeout(() => {
          scrollToLeiaMessage(lastMessage.id!);
        }, 150);
        return () => clearTimeout(timer);
      }
    }
  }, [messages, scrollToLeiaMessage]);

  // Scroll automático cuando el usuario envía un mensaje
  useEffect(() => {
    if (messages.length > 0 && !messages[messages.length - 1].isLeia) {
      const lastMessage = messages[messages.length - 1];
      if (lastMessage.id) {
        // Pequeño delay para asegurar que el DOM se ha actualizado
        const timer = setTimeout(() => {
          scrollToLeiaMessage(lastMessage.id!);
        }, 100);
        return () => clearTimeout(timer);
      }
    }
  }, [messages, scrollToLeiaMessage]);

  // Scroll automático mejorado para móviles
  // Auto-scroll disabled - users can manually scroll
  // useEffect(() => {
  //   if (messages.length > 0) {
  //     // Scroll suave al final cuando se cargan mensajes inicialmente
  //     setTimeout(() => {
  //       scrollToBottom(false);
  //     }, 100);
  //   }
  // }, [messages, scrollToBottom]);

  // Detectar si el usuario está arriba y hay mensajes nuevos
  useEffect(() => {
    const chatContainer = chatMessagesRef.current;
    if (!chatContainer) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = chatContainer;
      const isNearBottom = scrollHeight - scrollTop - clientHeight < 100;

      if (isNearBottom) {
        setShowScrollButton(false);
        setHasNewMessages(false);
      } else {
        setShowScrollButton(true);
      }
    };

    chatContainer.addEventListener("scroll", handleScroll);
    return () => chatContainer.removeEventListener("scroll", handleScroll);
  }, []);

  // Mostrar botón cuando hay mensajes nuevos y el usuario no está abajo
  useEffect(() => {
    if (messages.length > 0) {
      const chatContainer = chatMessagesRef.current;
      if (chatContainer) {
        const { scrollTop, scrollHeight, clientHeight } = chatContainer;
        const isNearBottom = scrollHeight - scrollTop - clientHeight < 100;

        if (!isNearBottom) {
          setHasNewMessages(true);
          setShowScrollButton(true);
        }
      }
    }
  }, [messages]);

  // Computes the wire-format tool list from the live registry. Strips
  // `execute` (frontend-only) and keeps only what the runner needs to
  // declare them to OpenAI Responses.
  const buildToolsPayload = useCallback(() => {
    const entries = Object.entries(toolsRef.current);
    return entries.map(([name, tool]) => ({
      name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }, []);

  // A short coaching message the background supervisor may push to the
  // student (delivered piggybacked on a turn's response). Instructor-only
  // flags never reach here — only an explicit nudge does.
  const [nudge, setNudge] = useState<string | null>(null);
  const [dismissedPartialTurnId, setDismissedPartialTurnId] = useState<string | null>(null);
  const partialRound = multiLeia?.state?.lastPartial;
  const showPartialRound = Boolean(
    partialRound && partialRound.turnId !== dismissedPartialTurnId,
  );

  const clearNudgeTimer = useCallback(() => {
    if (nudgeTimerRef.current !== null) {
      clearTimeout(nudgeTimerRef.current);
      nudgeTimerRef.current = null;
    }
  }, []);

  const showNudge = useCallback((text: string) => {
    setNudge(text);
    clearNudgeTimer();
    nudgeTimerRef.current = setTimeout(() => {
      nudgeTimerRef.current = null;
      setNudge(null);
    }, 15000);
  }, [clearNudgeTimer]);

  const hideNudge = useCallback(() => {
    clearNudgeTimer();
    setNudge(null);
  }, [clearNudgeTimer]);

  useEffect(() => () => clearNudgeTimer(), [clearNudgeTimer]);

  // Runs a single user turn against the backend, looping while the model
  // returns tool calls. Each call is executed via the local tools
  // registry and its output shipped back as a function_call_output.
  // Resolves with one legacy LEIA response or the ordered set of actor
  // messages produced by a MultiLEIA graph traversal.
  const runMessageTurn = useCallback(
    async (initialMessage: string | null): Promise<Message[]> => {
      const toolsPayload = buildToolsPayload();
      const baseUrl = `${import.meta.env.VITE_APP_BACKEND}/api/v1/interactions/${sessionId}/messages`;

      if (multiLeia && initialMessage !== null) {
        const response = await fetch(`${baseUrl}/stream`, {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ message: initialMessage }),
        });
        if (!response.ok) {
          const errorBody = await response.text();
          throw new Error(errorBody || `Conversation stream failed (${response.status})`);
        }

        let completed = false;
        await consumeSseResponse(response, async (event, rawData) => {
          const data = rawData as {
            message?: Message;
            state?: MultiLeiaPayload["state"];
            nudge?: string;
            error?: string;
            nextActorId?: string;
          };

          if (event === "route" && data.nextActorId) {
            setMultiLeia((previous) =>
              previous
                ? {
                    ...previous,
                    state: { ...previous.state, nextActorId: data.nextActorId },
                  }
                : previous,
            );
            return;
          }

          if (event === "message" && data.message) {
            const incoming: Message = {
              ...data.message,
              timestamp: data.message.timestamp || new Date(),
              isLeia: true,
              id: data.message.id || generateMessageId(),
            };
            setMessages((previous) => {
              const duplicated = previous.some(
                (candidate) =>
                  (incoming.id && candidate.id === incoming.id) ||
                  (incoming.turnId &&
                    incoming.sequence !== undefined &&
                    candidate.turnId === incoming.turnId &&
                    candidate.sequence === incoming.sequence),
              );
              return duplicated ? previous : [...previous, incoming];
            });

            window.requestAnimationFrame(() => scrollToBottom(true));
            return;
          }

          if (event === "complete") {
            completed = true;
            if (data.state) {
              setMultiLeia((previous) =>
                previous ? { ...previous, state: data.state } : previous,
              );
            }
            if (typeof data.nudge === "string" && data.nudge.trim()) {
              showNudge(data.nudge.trim());
            }
            return;
          }

          if (event === "error") {
            throw new Error(data.error || "The MultiLEIA conversation stream failed");
          }
        });

        if (!completed) {
          throw new Error("The conversation stream closed before the round completed");
        }
        return [];
      }

      const initialBody: Record<string, unknown> = {};
      if (initialMessage !== null) initialBody.message = initialMessage;
      if (toolsPayload.length > 0) initialBody.tools = toolsPayload;

      // The supervisor may piggyback a nudge on any response in the round-trip
      // (including an intermediate toolCalls response), so capture it whenever
      // it appears, not just on the final turn.
      const captureNudge = (resp: { data?: { nudge?: unknown } }) => {
        if (typeof resp.data?.nudge === "string" && resp.data.nudge.trim()) {
          showNudge(resp.data.nudge.trim());
        }
      };

      let response = await axios.post(baseUrl, initialBody);
      captureNudge(response);
      // Cap the round-trip depth so a misbehaving tool loop cannot brick
      // the UI. Matches the practical ceiling we see in tool-using flows.
      for (let i = 0; i < 8; i++) {
        const calls = response.data?.toolCalls;
        if (!Array.isArray(calls) || calls.length === 0) break;

        const results = await Promise.all(
          calls.map(async (call: { callId: string; name: string; arguments: string }) => {
            const tool = toolsRef.current[call.name];
            let output: unknown;
            if (!tool) {
              output = { error: `tool '${call.name}' is not registered on this client` };
            } else {
              let args: Record<string, unknown> = {};
              try {
                args = call.arguments ? JSON.parse(call.arguments) : {};
              } catch {
                args = {};
              }
              try {
                output = await tool.execute(args);
              } catch (err) {
                output = { error: (err as Error).message ?? "tool execution failed" };
              }
            }
            return { callId: call.callId, output };
          })
        );

        const continuationBody: Record<string, unknown> = { toolResults: results };
        if (toolsPayload.length > 0) continuationBody.tools = toolsPayload;
        response = await axios.post(baseUrl, continuationBody);
        captureNudge(response);
      }

      if (response.data?.conversationDynamics) {
        setSession((previous) => previous ? { ...previous, conversationDynamics: response.data.conversationDynamics } : previous);
      }
      if (Array.isArray(response.data?.messages)) {
        if (response.data?.state) {
          setMultiLeia((previous) =>
            previous ? { ...previous, state: response.data.state } : previous,
          );
        }
        return response.data.messages.map((message: Message) => ({
          ...message,
          timestamp: message.timestamp || new Date(),
          isLeia: true,
          id: message.id || generateMessageId(),
        }));
      }

      return typeof response.data?.message === "string" && response.data.message
        ? [
            {
              text: response.data.message,
              timestamp: new Date(),
              isLeia: true,
              id: generateMessageId(),
            },
          ]
        : [];
    },
    [buildToolsPayload, multiLeia, scrollToBottom, sessionId, showNudge]
  );

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (dataUsageConsentPending || openingPending || conversationClosed) return;
    if (configuration?.mode === "transcription") return;
    if (sendingMessage || retryingMessage) return;

    const messageText = newMessageText.trim();
    if (!messageText) return;

    // Ocultar el tooltip cuando se envía el primer mensaje
    setShowTooltip(false);

    setNewMessageText("");

    if (inputRef.current) {
      inputRef.current.style.height = "auto";
    }
    const newMessage: Message = {
      text: messageText,
      timestamp: new Date(),
      isLeia: false,
      id: generateMessageId(),
    };

    setMessages((prev) => [...prev, newMessage]);
    setSendingMessage(true);

    hideNudge(); //If student sends a message, nudge dissapears
    // Auto-scroll disabled
    // scrollToBottom();

    try {
      const leiaMessages = await runMessageTurn(messageText);
      if (leiaMessages.length > 0) {
        setMessages((prev) => [...prev, ...leiaMessages]);
      }
    } catch {
      setFailedMessage(messageText);
      setMessages((prev) => [
        ...prev,
        {
          text: "This message is taking longer than usual.",
          timestamp: new Date(),
          isLeia: true,
          id: generateMessageId(),
        },
      ]);
    } finally {
      setSendingMessage(false);
    }
  };

  const loadChatEvaluationIfEnabled = useCallback(async () => {
    const hasAutomaticEvaluation = configuration?.evaluationMode
      ? configuration.evaluationMode !== "none"
      : Boolean(configuration?.evaluateSolution);
    const shouldShowChatEvaluation =
      !configuration?.askSolution &&
      configuration?.showSolution !== false &&
      hasAutomaticEvaluation;
    if (!shouldShowChatEvaluation || !sessionId) {
      setChatEvaluation(null);
      return;
    }
    try {
      const evalResponse = await axios.get(
        `${import.meta.env.VITE_APP_BACKEND}/api/v1/interactions/${sessionId}/evaluation/`,
      );
      if (evalResponse.status === 200) {
        setChatEvaluation({
          evaluation: evalResponse.data?.evaluation ?? null,
          rubricEvaluation: evalResponse.data?.rubricEvaluation ?? null,
        });
      }
    } catch (evalError) {
      console.error("Failed to fetch evaluation after finishing chat:", evalError);
    }
  }, [configuration, sessionId]);

  const finishSession = useCallback(async (timedOut = false) => {
    if (finishPending.current || dataUsageConsentPending || !sessionId) return;
    finishPending.current = true;
    setConcluding(true);
    // Events still queued belong to the session that is about to end.
    void sessionEvents.flush();
    try {
      const { data } = await axios.post<Session>(
        `${import.meta.env.VITE_APP_BACKEND}/api/v1/interactions/${sessionId}/finish`,
      );
      localStorage.setItem("session", JSON.stringify(data));
      setFinishedOnTimeout(timedOut);
      setSession((previous) => ({ ...previous, ...data }));
    } catch (error: unknown) {
      setLoadError(getRequestErrorMessage(error));
    } finally {
      finishPending.current = false;
      setConcluding(false);
    }
  }, [dataUsageConsentPending, sessionId]);

  const handleFinishConversation = () => {
    if (!canFinishConversation || dataUsageConsentPending || finishPending.current) return;
    if (
      !messages.length &&
      (requiresConversationForNextStage ||
        (configuration?.mode !== "transcription" &&
          audioMode !== "luke" &&
          audioMode !== "audio"))
    ) return;
    if (configuration?.askSolution) {
      navigate("/edit");
    } else {
      void finishSession();
    }
  };

  const handleDataUsageConsentDecision = async (accepted: boolean) => {
    if (dataUsageConsentSubmitting) return;
    setDataUsageConsentSubmitting(true);
    try {
      const response = await axios.post(
        `${import.meta.env.VITE_APP_BACKEND}/api/v1/interactions/${sessionId}/data-usage-consent`,
        { accepted },
      );
      setSession(response.data.session);
      localStorage.setItem("session", JSON.stringify(response.data.session));
      if (configuration?.mode !== "transcription" && Array.isArray(response.data.messages)) {
        setMessages(response.data.messages);
      }
    } catch (error: unknown) {
      setLoadError(getRequestErrorMessage(error));
    } finally {
      setDataUsageConsentSubmitting(false);
    }
  };

  useEffect(() => {
    if (session?.finishedAt) void loadChatEvaluationIfEnabled();
  }, [session?.finishedAt, loadChatEvaluationIfEnabled]);

  const renderStudentInfographic = () =>
    studentInfographic ? (
      <InfographicViewer
        ref={studentInfographicViewerRef}
        src={studentInfographic.src}
        candidateSources={[
          studentInfographic.src,
          studentInfographic.fallbackSrc,
          ...(studentInfographic.fallbackSources || []),
        ]}
        title="Exercise infographic"
        hidden
      />
    ) : null;

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="max-w-md p-6 bg-red-50 rounded-xl">
          <h1 className="text-2xl font-bold text-red-700 mb-2">
            Error loading the exercise
          </h1>
          <p className="text-red-600 mb-4">{loadError}</p>
          <p className="font-semibold text-red-700 mb-4">
            Try again or contact the person in charge
          </p>
          <button
            onClick={() => navigate("/")}
            className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
          >
            Go back
          </button>
        </div>
      </div>
    );
  }

  const progress: ActivityProgressProps = {
    stage: session?.stage,
    stagePlan: session?.stagePlan,
    currentStage: {
      askSolution: Boolean(configuration?.askSolution),
      mode: configuration?.mode === "transcription" ? "transcription" : "conversation",
    },
    phase: session?.finishedAt ? "completed" : showStageIntro ? "ready" : "conversation",
    solutionSubmitted: typeof session?.result === "string",
  };
  const timer = !dataUsageConsentPending && sessionTime && session?.startedAt && !session.finishedAt ? (
    <SessionTimer
      durationMinutes={sessionTime}
      sessionStartedAt={session.startedAt}
      onExpire={() => void finishSession(true)}
    />
  ) : null;

  if (session?.finishedAt) {
    const isFinalStage = !session.stage?.hasNext;
    return (
      <ActivityCompletion
        progress={progress}
        sessionId={sessionId}
        formUrl={replication?.form}
        onHome={() => navigate("/")}
        footerContent={isFinalStage && session.spectateUrl ? <ConversationViewerLink url={session.spectateUrl} /> : undefined}
        notice={finishedOnTimeout ? "Time is up. This stage has ended." : undefined}
      >
        <ActivityEvaluation evaluation={chatEvaluation?.evaluation} rubricEvaluation={chatEvaluation?.rubricEvaluation} />
      </ActivityCompletion>
    );
  }

  if (showStageIntro && !dataUsageConsentPending) {
    const transcription = configuration?.mode === "transcription";
    return (
      <ActivityScreen
        title={session?.stage ? `Stage ${session.stage.number}` : "Start your activity"}
        subtitle={session?.stage && session.stage.number > 1
          ? `Stage ${session.stage.number - 1} is complete. You’re about to start a new task.`
          : undefined}
        progress={progress}
      >
        <ActivityScrollCard title="What you’ll do">
          <div className="space-y-3">
            {exercise?.description && <p className="whitespace-pre-wrap text-slate-700">{exercise.description}</p>}
            {audioMode !== "text" ? (
              <div className="flex gap-3 rounded-lg bg-blue-50 p-4 text-blue-950">
                <MicrophoneIcon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                <div>
                  <h3 className="font-semibold">Use your microphone</h3>
                  <p className="mt-1">When prompted, allow microphone access so you can speak with LEIA. Use the mute control to pause your microphone.</p>
                </div>
              </div>
            ) : (
              <p>{transcription ? "Review the transcript for this stage." : "Use the chat to talk with LEIA during this stage."}</p>
            )}
            {configuration?.askSolution && (
              <p>After {transcription ? "reviewing the transcript" : "the conversation"}, open the editor and send your solution to complete this stage.</p>
            )}
            {session?.previousConversation?.enabled && (
              <div className="flex gap-3 rounded-lg bg-blue-50 p-4 text-blue-950">
                <ChatBubbleLeftRightIcon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                <p>
                  {session.previousConversation.availability === "editor"
                    ? `Use the Conversation button in the editor to revisit Stage ${session.previousConversation.stageNumber}.`
                    : `Use the Conversation button to revisit Stage ${session.previousConversation.stageNumber} during this stage.`}
                </p>
              </div>
            )}
            {session?.previousSubmittedSolution?.enabled && (
              <div className="flex gap-3 rounded-lg bg-blue-50 p-4 text-blue-950">
                <DocumentTextIcon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                <p>
                  {session.previousSubmittedSolution.availability === "editor"
                    ? `Use the Submitted solution button in the editor to revisit your Stage ${session.previousSubmittedSolution.stageNumber} solution.`
                    : `Use the Submitted solution button to revisit your Stage ${session.previousSubmittedSolution.stageNumber} solution during this stage.`}
                </p>
              </div>
            )}
          </div>
        </ActivityScrollCard>
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-slate-200 pt-4">
          <button type="button" disabled={concluding}
            onClick={() => {
              sessionStorage.setItem(introStorageKey, "true");
              setShowStageIntro(false);
            }}
            className="rounded-md bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-50">
            {session?.stage ? `Start Stage ${session.stage.number}` : "Continue Task"}
          </button>
          {timer && <div className="flex items-center gap-2 text-sm text-slate-700">Time remaining {timer}</div>}
        </div>
      </ActivityScreen>
    );
  }

  return (
    <div className="flex flex-col h-screen bg-white chat-container">
      {/* Meta viewport para móviles */}
      <meta
        name="viewport"
        content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no"
      />

      {dataUsageConsentPending && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full mx-4 shadow-xl max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b">
              <h2 className="text-xl font-semibold text-gray-900">
                Data Usage Consent Acceptance
              </h2>
            </div>
            <div className="px-6 py-4">
              <p className="text-gray-600 whitespace-pre-wrap">
                {session?.dataUsage?.config.dataUsageConsentMessage}
              </p>
              {eventsEnabled && (
                <p className="mt-3 text-sm text-gray-500">
                  {SESSION_EVENTS_CONSENT_NOTICE}
                </p>
              )}
            </div>
            <div className="px-6 py-4 border-t flex flex-col sm:flex-row justify-end gap-2">
              <button
                type="button"
                disabled={dataUsageConsentSubmitting}
                onClick={() => handleDataUsageConsentDecision(false)}
                className="px-4 py-2 text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                No, I do not consent
              </button>
              <button
                type="button"
                disabled={dataUsageConsentSubmitting}
                onClick={() => handleDataUsageConsentDecision(true)}
                className="px-4 py-2 text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                Yes, I consent
              </button>
            </div>
          </div>
        </div>
      )}

      {showInstructions && !dataUsageConsentPending && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full mx-4 shadow-xl max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center px-6 py-4 border-b">
              <h2 className="text-xl font-semibold text-gray-900">
                Instructions
              </h2>
              <button
                onClick={() => setShowInstructions(false)}
                className="text-gray-400 hover:text-gray-500"
              >
                <svg
                  className="w-6 h-6"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </button>
            </div>
            <div className="px-6 py-4">
              <p className="text-gray-600">{exercise?.description}</p>
              <p className="text-gray-600 mt-4">
                
                {(audioMode === "audio" || audioMode === "luke")
                  ? " Make sure your microphone is enabled, your microphone will be unmuted automatically after closing this dialog. You can toggle the mute button whenever you need. "
                  : ""}
                  When you're ready, click the button below to start the task.
              </p>
            </div>
            <div className="px-6 py-4 border-t flex justify-end">
              <button
                onClick={() => setShowInstructions(false)}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
              >
                Continue Task
              </button>
            </div>
          </div>
        </div>
      )}

      <header className="sticky top-0 z-30 flex shrink-0 flex-wrap items-center justify-between gap-3 border-b bg-white px-4 py-2 sm:flex-nowrap">
        <div className="flex w-full min-w-0 items-center gap-3">
          <img src="/logo/leia_main_dark.png" alt="LEIA Logo" className="h-6 w-6 shrink-0" />
          <ActivityProgress {...progress} />
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
          {timer}
        <button
            onClick={() => setShowNotes(!showNotes)}
            className="px-3 py-1.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 flex items-center gap-1"
            >
              <svg
                className="w-4 h-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <PencilSquareIcon className="w-4 h-4" />
              </svg>
              <span className="hidden sm:inline">Notes</span>
            </button>

          {session?.previousConversation?.enabled &&
            session.previousConversation.availability !== "editor" && (
              <button
                type="button"
                onClick={() =>
                  setShowPreviousConversation((prev) => !prev)
                }
                aria-pressed={showPreviousConversation}
                aria-label="Conversation"
                title={`View Stage ${session.previousConversation.stageNumber} conversation`}
                className={`px-3 py-1.5 text-sm border rounded-md flex items-center gap-1 ${
                  showPreviousConversation
                    ? "text-blue-700 bg-blue-50 border-blue-300 hover:bg-blue-100"
                    : "text-gray-700 bg-white border-gray-300 hover:bg-gray-50"
                }`}
              >
                <ChatBubbleLeftRightIcon className="w-4 h-4" />
                <span className="hidden sm:inline">Conversation</span>
              </button>
            )}

          {session?.previousSubmittedSolution?.enabled &&
            session.previousSubmittedSolution.availability !== "editor" && (
              <button
                type="button"
                onClick={() =>
                  setShowPreviousSubmittedSolution((prev) => !prev)
                }
                aria-pressed={showPreviousSubmittedSolution}
                aria-label="Submitted solution"
                title={`View Stage ${session.previousSubmittedSolution.stageNumber} submitted solution`}
                className={`px-3 py-1.5 text-sm border rounded-md flex items-center gap-1 ${
                  showPreviousSubmittedSolution
                    ? "text-blue-700 bg-blue-50 border-blue-300 hover:bg-blue-100"
                    : "text-gray-700 bg-white border-gray-300 hover:bg-gray-50"
                }`}
              >
                <DocumentTextIcon className="w-4 h-4" />
                <span className="hidden sm:inline">Submitted solution</span>
              </button>
            )}

          {hasStudentInfographic && (
            <button
              onClick={() => studentInfographicViewerRef.current?.open()}
              className="px-3 py-1.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 flex items-center gap-1"
              title="Open exercise guidance"
              aria-label="Open exercise guidance"
            >
              <PhotoIcon className="w-4 h-4" />
              <span className="hidden sm:inline">Guidance</span>
            </button>
          )}
          <button
            onClick={() => setShowInstructions(true)}
            className="px-3 py-1.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 flex items-center gap-1"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 20 20"
              fill="currentColor"
              className="w-4 h-4"
            >
              <path
                fillRule="evenodd"
                d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a.75.75 0 000 1.5h.253a.25.25 0 01.244.304l-.459 2.066A1.75 1.75 0 0010.747 15H11a.75.75 0 000-1.5h-.253a.25.25 0 01-.244-.304l.459-2.066A1.75 1.75 0 009.253 9H9z"
                clipRule="evenodd"
              />
            </svg>
            <span className="hidden sm:inline">Instructions</span>
          </button>
          <button
            onClick={handleFinishConversation}
            title={
              !canFinishConversation
                ? "LEIA will decide when the conversation ends"
                : requiresConversationForNextStage && !messages.length
                  ? "Have a conversation before finishing because a later stage uses it"
                  : undefined
            }
            disabled={
              !canFinishConversation ||
              concluding ||
              dataUsageConsentPending ||
              (!messages.length &&
                (requiresConversationForNextStage ||
                  (configuration?.mode !== "transcription" &&
                    audioMode !== "luke" &&
                    audioMode !== "audio")))
            }
            className="px-3 py-1.5 text-sm text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {concluding
              ? "Finishing…"
              : configuration?.askSolution
                ? "Continue to solution"
                : session?.stage ? `Finish Stage ${session.stage.number}` : "Finish activity"}
          </button>
        </div>
      </header>
      {showNotes && <NotesWidget />}
      {showPreviousConversation &&
        !dataUsageConsentPending &&
        sessionId &&
        session?.previousConversation?.enabled &&
        session.previousConversation.availability !== "editor" && (
          <PreviousConversationWidget
            sessionId={sessionId}
            stageNumber={session.previousConversation.stageNumber}
            view="chat"
            onClose={() => setShowPreviousConversation(false)}
          />
        )}
      {showPreviousSubmittedSolution &&
        !dataUsageConsentPending &&
        sessionId &&
        session?.previousSubmittedSolution?.enabled &&
        session.previousSubmittedSolution.availability !== "editor" && (
          <PreviousSubmittedSolutionWidget
            sessionId={sessionId}
            stageNumber={session.previousSubmittedSolution.stageNumber}
            view="chat"
            onClose={() => setShowPreviousSubmittedSolution(false)}
          />
        )}
      {/* Widget side panel — text mode only. Luke mode renders its own
          slots inside LukeAudioWidget; here we mount the same widgets in
          a fixed right pane and bridge their tools out to the round-trip
          loop owned by handleSubmit. */}
      {hasStudentInfographic && renderStudentInfographic()}

      <div className="relative flex min-h-0 flex-1 flex-col">
      {hasTextWidgets && (
        <VoiceModeWithWidgets widgets={widgetDefs}>
          {({ rightSlot, leftSlot }) => {
            return (
              <>
                <ToolsBridge onTools={handleToolsSync} />
                {rightSlot && (
                  <div className="absolute inset-y-0 right-0 w-1/2 z-20 flex flex-col overflow-hidden border-l bg-neutral-900 text-white border-neutral-800">
                    {rightSlot}
                  </div>
                )}
                {leftSlot && (
                  <div className="absolute inset-y-0 left-0 w-1/2 z-20 flex flex-col overflow-hidden border-r bg-neutral-900 text-white border-neutral-800">
                    {leftSlot}
                  </div>
                )}
              </>
            );
          }}
        </VoiceModeWithWidgets>
      )}

      {/* Contenido principal - Condicional según el modo */}
      {audioMode === "luke" ? (
        /* Vista Luke - Componente nativo en el centro */
        <div className="flex-1 flex flex-col overflow-hidden">
          {lukeToken.isReady && lukeConfig ? (
            (() => {
              const base = (
                <LukeAudioWidget
                  wsUrl={lukeToken.wsUrl!}
                  token={lukeToken.token!}
                  lukeConfig={lukeConfig}
                  leiaName={leiaName || undefined}
                  avatarSrc={personaAvatar || undefined}
                  avatarFallbackSrc={personaAvatarFallbackSrc || undefined}
                  forceMute={lukeForceMute}
                  showTranscription={!hideAudioTranscription}
                  mode="inline"
                  onTranscriptComplete={handleTranscriptComplete}
                />
              );

              if (widgetDefs.length === 0) return base;
              return (
                <VoiceModeWithWidgets widgets={widgetDefs}>
                  {({ tools, leftSlot, rightSlot }) => {
                    return (
                      <LukeAudioWidget
                        wsUrl={lukeToken.wsUrl!}
                        token={lukeToken.token!}
                        lukeConfig={lukeConfig}
                        leiaName={leiaName || undefined}
                        avatarSrc={personaAvatar || undefined}
                        avatarFallbackSrc={personaAvatarFallbackSrc || undefined}
                        forceMute={lukeForceMute}
                        showTranscription={!hideAudioTranscription}
                        mode="inline"
                        tools={
                          tools as Record<
                            string,
                            import("@leia-org/luke-client").FrontendTool
                          >
                        }
                        leftSlot={leftSlot}
                        rightSlot={rightSlot}
                        onTranscriptComplete={handleTranscriptComplete}
                      />
                    );
                  }}
                </VoiceModeWithWidgets>
              );
            })()
          ) : (
            <div className="flex-1 flex items-center justify-center bg-gray-50">
              <div className="flex flex-col items-center gap-3">
                <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
                <p className="text-gray-500 text-sm">Connecting to voice...</p>
              </div>
            </div>
          )}
        </div>
      ) : configuration?.mode === "transcription" &&
      !configuration?.data?.messages &&
      configuration?.data?.link ? (
        /* Vista de transcripción externa */
        <div className="flex-1 flex items-center justify-center bg-gray-50 px-4">
          <div className="max-w-md w-full bg-white rounded-2xl shadow-lg p-8 text-center">
            <div className="mb-6">
              <div className="w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <svg
                  className="w-8 h-8 text-blue-600"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                  />
                </svg>
              </div>
              <h2 className="text-2xl font-semibold text-gray-900 mb-3">
                Transcription Exercise
              </h2>
              <p className="text-gray-600 mb-6">
                This exercise is configured in transcription mode. Click the
                button below to access the external transcription content.
              </p>
            </div>
            <button
              onClick={() =>
                window.open(
                  configuration.data.link,
                  "_blank",
                  "noopener,noreferrer",
                )
              }
              className="w-full px-6 py-3 bg-blue-600 text-white font-medium rounded-xl hover:bg-blue-700 transition-colors duration-200 flex items-center justify-center gap-3 shadow-sm"
            >
              <svg
                className="w-5 h-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                />
              </svg>
              Open Transcription
            </button>
          </div>
        </div>
      ) : (
        /* Vista de chat normal (funciona para texto y audio) */
        <div
          className="flex-1 overflow-y-auto px-4 pb-20 md:pb-32 scroll-smooth bg-gray-50 chat-messages"
          style={{
            height: mobileUtils.isMobile()
              ? `${mobileUtils.getMobileViewportHeight() - 120}px`
              : "auto",
            minHeight: "400px",
            maxHeight: mobileUtils.isMobile() ? "calc(100vh - 140px)" : "none",
            background: "#f9fafb",
            // Carve out the half that the widget panel occupies so the
            // messages don't slide under it.
            paddingLeft: hasLeftSidePanel ? "50%" : undefined,
            paddingRight: hasRightSidePanel ? "50%" : undefined,
          }}
        >
          <div
            ref={chatMessagesRef}
            className="max-w-3xl mx-auto space-y-4 py-4"
          >
            {hideAudioTranscription && (<LiveTranscriptionNotice/>)}
            {!hideAudioTranscription && messages.map((msg, index, visibleMessages) => {
              const actor = msg.senderId
                ? multiLeiaActors.get(msg.senderId)
                : undefined;
              const actorName = msg.senderName || actor?.name || leiaName || "LEIA";
              const actorAvatar = actor?.avatar || personaAvatar;
              const actorAvatarFallback = actor
                ? buildOriginalAvatarPath("personas", actor.personaId || "") ||
                  buildOriginalAvatarPath("leias", actor.leiaId || "")
                : personaAvatarFallbackSrc;

              return (
              <div
                key={msg.id || index}
                id={`message-${msg.id || index}`}
                ref={
                  msg.isLeia && index === visibleMessages.length - 1
                    ? lastLeiaMessageRef
                    : null
                }
                className={`flex items-end gap-2 ${
                  msg.isLeia ? "flex-row" : "flex-row-reverse"
                }`}
              >
                <div
                  className={`w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 overflow-hidden ${
                    msg.isLeia ? "bg-blue-50" : "bg-blue-600"
                  }`}
                >
                  {msg.isLeia ? (
                    actorAvatar || actorAvatarFallback ? (
                      <PersonaAvatar
                        src={actorAvatar}
                        fallbackSrc={actorAvatarFallback}
                        alt={`${actorName} avatar`}
                        label={actorName}
                        size="md"
                      />
                    ) : (
                      <UserCircleIcon className="w-6 h-6 text-blue-700" />
                    )
                  ) : (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      className="w-6 h-6 text-white"
                    >
                      <path d="M10 8a3 3 0 100-6 3 3 0 000 6zM3.465 14.493a1.23 1.23 0 00.41 1.412A9.957 9.957 0 0010 18c2.31 0 4.438-.784 6.131-2.1.43-.333.604-.903.408-1.41a7.002 7.002 0 00-13.074.003z" />
                    </svg>
                  )}
                </div>
                <div
                  className={`min-w-0 max-w-[85%] sm:max-w-[80%] px-4 py-2 break-words ${
                    msg.isLeia
                      ? "bg-white border border-gray-200 text-gray-900 rounded-t-2xl rounded-r-2xl rounded-bl-md shadow-sm"
                      : "bg-blue-600 text-white rounded-t-2xl rounded-l-2xl rounded-br-md shadow-sm"
                  }`}
                >
                  {msg.isLeia && multiLeia && (
                    <p className="mb-1 text-xs font-semibold text-blue-700">
                      {actorName}
                    </p>
                  )}
                  {msg.isLeia && audioMode === "text" ? (
                    <div className="text-[15px] leading-relaxed">
                      <ChatMarkdown text={msg.text} />
                    </div>
                  ) : (
                    <p className="text-[15px] leading-relaxed whitespace-pre-wrap">
                      {msg.text}
                    </p>
                  )}
                  {/* Mostrar botón de reintento si es el último mensaje, es de LEIA, hay un mensaje fallido y contiene el texto de error */}
                  {msg.isLeia &&
                    index === visibleMessages.length - 1 &&
                    failedMessage &&
                    msg.text.includes(
                      "This message is taking longer than usual.",
                    ) && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <button
                          onClick={retryFailedMessage}
                          disabled={retryingMessage || conversationClosed}
                          className="flex items-center gap-2 px-3 py-1.5 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                        >
                          {retryingMessage ? (
                            <>
                              <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                              Retrying...
                            </>
                          ) : (
                            <>
                              <svg
                                className="w-4 h-4"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2}
                                  d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                                />
                              </svg>
                              Retry
                            </>
                          )}
                        </button>
                      </div>
                    )}
                </div>
              </div>
              );
            })}
            {sendingMessage && (
              <div className="flex items-end gap-2">
                {typingAvatar || typingAvatarFallback ? (
                  <div className="w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 overflow-hidden bg-blue-50">
                    <PersonaAvatar
                      src={typingAvatar}
                      fallbackSrc={typingAvatarFallback}
                      alt={`${typingActor?.name || leiaName || "LEIA"} avatar`}
                      label={typingActor?.name || leiaName || "LEIA"}
                      size="md"
                    />
                  </div>
                ) : (
                  <div className="w-10 h-10 rounded-full bg-blue-50 flex items-center justify-center flex-shrink-0">
                    <UserCircleIcon className="w-6 h-6 text-blue-700" />
                  </div>
                )}
                <div className="min-w-[60px] bg-white border border-gray-200 rounded-t-2xl rounded-r-2xl rounded-bl-md px-4 py-3 shadow-sm">
                  <TypingAnimation />
                </div>
              </div>
            )}
            {showPartialRound && partialRound && (
              <div className="flex justify-center my-2" role="status">
                <div className="max-w-xl w-full bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 shadow-sm flex items-start gap-3">
                  <ExclamationTriangleIcon className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <p className="text-sm font-semibold text-amber-950">
                      The MultiLEIA round ended early
                    </p>
                    <p className="text-sm text-amber-900 mt-0.5">
                      {partialRound.actorName} could not respond. The messages already shown were saved, and you can continue the conversation normally.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDismissedPartialTurnId(partialRound.turnId)}
                    className="text-amber-500 hover:text-amber-700 flex-shrink-0"
                    aria-label="Dismiss incomplete round notice"
                  >
                    <XMarkIcon className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
            {nudge && (
              <div className="flex justify-center my-2">
                <div className="max-w-xl w-full bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 shadow-sm flex items-start gap-3">
                  <SparklesIcon className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                  <p className="text-sm text-amber-900 flex-1">{nudge}</p>
                  <button
                    type="button"
                    onClick={hideNudge}
                    className="text-amber-400 hover:text-amber-600 flex-shrink-0"
                    aria-label="Dismiss"
                  >
                    <XMarkIcon className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Input de chat - Ocultar en transcripción externa y en modo luke */}
      {audioMode !== "luke" && !(
        configuration?.mode === "transcription" &&
        !configuration?.data?.messages &&
        configuration?.data?.link
      ) && (
        <div
          className="fixed bottom-0 px-4 pb-6 bg-gray-50 z-10 chat-input"
          style={{
            left: hasLeftSidePanel ? "50%" : 0,
            right: hasRightSidePanel ? "50%" : 0,
          }}
        >
          <div className="max-w-3xl mx-auto relative">
            {/* Tooltip de mensaje de ejemplo */}
            {showTooltip && messages.length === 0 && (
              <div className="absolute bottom-full mb-2 left-0 right-0 z-20">
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 shadow-lg max-w-sm mx-auto">
                  <div className="flex items-start gap-2">
                    <div className="flex-shrink-0">
                      <svg
                        className="w-5 h-5 text-blue-600 mt-0.5"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                        />
                      </svg>
                    </div>
                    <div className="flex-1">
                      <p className="text-sm text-blue-800 mb-2">
                        <strong>
                          {audioMode === "audio"
                            ? "Try saying:"
                            : "Try typing:"}
                        </strong>
                      </p>
                      {audioMode === "audio" ? (
                        <p className="text-sm text-blue-700 bg-blue-100 rounded px-3 py-2">
                          {tooltipMessage ||
                            "Hi, my name is (...) and I am here to (...), nice to meet you!"}
                        </p>
                      ) : (
                        <>
                          <button
                            onClick={() =>
                              copyToInput(
                                tooltipMessage ||
                                  "Hi, my name is (...) and I am here to (...), nice to meet you!",
                              )
                            }
                            className="text-sm text-blue-600 hover:text-blue-800 bg-blue-100 hover:bg-blue-200 rounded px-3 py-1.5 transition-colors w-full text-left"
                          >
                            {tooltipMessage ||
                              "Hi, my name is (...) and I am here to (...), nice to meet you!"}
                          </button>
                          <p className="text-xs text-blue-600 mt-1">
                            Click to copy to input
                          </p>
                        </>
                      )}
                    </div>
                    <button
                      onClick={() => setShowTooltip(false)}
                      className="flex-shrink-0 text-blue-400 hover:text-blue-600"
                    >
                      <svg
                        className="w-4 h-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M6 18L18 6M6 6l12 12"
                        />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Scroll to bottom button */}
            {showScrollButton && (
              <div className="fixed bottom-32 right-8 z-10 animate-in fade-in slide-in-from-bottom-2">
                <button
                  onClick={() => {
                    scrollToBottom(true);
                    setHasNewMessages(false);
                  }}
                  className="bg-blue-600 hover:bg-blue-700 text-white rounded-full p-3 shadow-lg flex items-center gap-2 transition-all"
                >
                  <svg
                    className="w-5 h-5"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M19 14l-7 7m0 0l-7-7m7 7V3"
                    />
                  </svg>
                  {hasNewMessages && (
                    <span className="text-sm font-medium">New messages</span>
                  )}
                </button>
              </div>
            )}

            <form
              onSubmit={handleSubmit}
              className="flex gap-2 bg-white rounded-lg p-3 shadow-lg border border-gray-200"
            >
              <textarea
                ref={inputRef}
                value={conversationClosed ? "" : newMessageText}
                onChange={handleTextareaChange}
                onKeyDown={handleKeyDown}
                data-event-source="chat_input"
                placeholder={
                  conversationClosed
                    ? "The conversation has ended"
                    : configuration?.mode === "transcription"
                    ? "Disabled in transcription exercise"
                    : audioMode === "audio"
                      ? "Audio mode enabled - Use the audio controls to speak"
                      : "Type a message... (Shift+Enter for new line)"
                }
                className="flex-1 px-3 py-2 bg-transparent border-none focus:outline-none text-[15px] min-w-0 resize-none overflow-y-auto"
                style={{ minHeight: "40px", maxHeight: "150px" }}
                disabled={
                  conversationClosed ||
                  openingPending ||
                  dataUsageConsentPending ||
                  configuration?.mode === "transcription" ||
                  audioMode === "audio"
                }
                rows={1}
              />
              <button
                type="submit"
                disabled={
                  conversationClosed ||
                  openingPending ||
                  dataUsageConsentPending ||
                  configuration?.mode === "transcription" ||
                  audioMode === "audio" ||
                  !newMessageText.trim() ||
                  sendingMessage ||
                  retryingMessage
                }
                className="px-4 py-2 text-sm text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0 self-end"
              >
                Send
              </button>
            </form>
          </div>
        </div>
      )}

      </div>

      {/* Audio Controls Floating Popup - Legacy realtime mode */}
      {audioMode === "audio" && (
        <AudioControls
          isConnected={realtimeAudio.isConnected}
          isMuted={realtimeAudio.isMuted || realtimeAudio.forceMute}
          forceMute={realtimeAudio.forceMute}
          isLeiaSpeaking={realtimeAudio.isLeiaSpeaking}
          audioElement={realtimeAudio.audioElement}
          mediaStream={realtimeAudio.mediaStream}
          leiaAudioStream={realtimeAudio.leiaAudioStream}
          onToggleMute={realtimeAudio.toggleMute}
          onEndSession={handleFinishConversation}
        />
      )}

    </div>
  );
};
