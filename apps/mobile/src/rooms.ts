export { isSupabaseConfigured } from "./supabase";
import { requireSupabaseSession, supabase } from "./supabase";
import { logDevError } from "./devLogger";

export type RoomMode = "two" | "four";
export type RoomVisibility = "public" | "private";

export interface RoomSummary {
  room_id: string;
  room_code: string;
  game_mode: RoomMode;
  max_players: number;
  occupied_slots: number;
  status?: string;
  visibility?: RoomVisibility;
  seat?: number;
  players?: Array<{ seat: number; display_name: string; is_host: boolean; is_me?: boolean; post_match_choice?: "rematch" | "exit" | null }>;
}

function client() {
  if (!supabase) throw new Error("Supabase is not configured.");
  return supabase;
}

async function functionErrorDetails(error: unknown, scope: string, context: { roomId: string; action: string }): Promise<string> {
  const functionError = error as { message?: unknown; name?: unknown; context?: unknown; code?: unknown };
  const response = functionError?.context as {
    status?: number;
    clone?: () => { text?: () => Promise<string> };
    text?: () => Promise<string>;
  } | undefined;
  let status: number | undefined = typeof response?.status === "number" ? response.status : undefined;
  let responseBody = "";

  // React Native's Response may come from a different polyfill, so avoid
  // instanceof Response and inspect the response shape instead.
  if (response && (typeof response.clone === "function" || typeof response.text === "function")) {
    try {
      const readable = typeof response.clone === "function" ? response.clone() : response;
      if (typeof readable.text === "function") {
        responseBody = (await readable.text()).slice(0, 8000);
      }
    } catch (readError) {
      responseBody = "Could not read Edge Function response: " + String(readError);
    }
  }

  let parsedMessage: string | undefined;
  if (responseBody) {
    try {
      const parsed = JSON.parse(responseBody) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string") parsedMessage = parsed.error;
      else if (typeof parsed.message === "string") parsedMessage = parsed.message;
    } catch {
      // Keep the raw response in the development log; use the SDK message below.
    }
  }

  logDevError(scope, error, {
    ...context,
    httpStatus: status,
    errorCode: typeof functionError?.code === "string" ? functionError.code : undefined,
    responseBody: responseBody || "[No readable response body]",
    serverMessage: parsedMessage
  });

  return parsedMessage ?? (typeof functionError?.message === "string" ? functionError.message : String(error));
}

export async function createRoom(
  mode: RoomMode,
  visibility: RoomVisibility,
  displayName: string
): Promise<RoomSummary> {
  await requireSupabaseSession();
  const { data, error } = await client().rpc("casino_create_room", {
    p_game_mode: mode,
    p_visibility: visibility,
    p_display_name: displayName.trim()
  });
  if (error) { logDevError("room.create", error); throw new Error(error.message); }
  return data as RoomSummary;
}

export async function joinRoom(code: string, displayName: string): Promise<RoomSummary> {
  await requireSupabaseSession();
  const { data, error } = await client().rpc("casino_join_room", {
    p_room_code: code.trim().toUpperCase(),
    p_display_name: displayName.trim()
  });
  if (error) { logDevError("room.join", error); throw new Error(error.message); }
  return data as RoomSummary;
}

export async function joinPublicRoom(roomId: string, displayName: string): Promise<RoomSummary> {
  await requireSupabaseSession();
  const { data, error } = await client().rpc("casino_join_public_room", {
    p_room_id: roomId,
    p_display_name: displayName.trim()
  });
  if (error) { logDevError("room.join-public", error, { roomId }); throw new Error(error.message); }
  return data as RoomSummary;
}

export async function listPublicRooms(): Promise<RoomSummary[]> {
  await requireSupabaseSession();
  const { data, error } = await client().rpc("casino_list_public_rooms");
  if (error) { logDevError("room.list-public", error); throw new Error(error.message); }
  return (data ?? []) as RoomSummary[];
}

export function watchRoom(roomId: string, onChange: () => void) {
  const channel = client()
    .channel(`casino-room-${roomId}`)
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "casino_rooms",
      filter: `id=eq.${roomId}`
    }, onChange)
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "casino_room_players",
      filter: `room_id=eq.${roomId}`
    }, onChange)
    .subscribe((status, error) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        logDevError("room.realtime-subscription", error ?? new Error(status), { roomId, status });
      }
    });

  return () => {
    void client().removeChannel(channel).catch((error) => {
      logDevError("room.realtime-unsubscribe", error, { roomId });
    });
  };
}

export async function getRoom(roomId: string): Promise<RoomSummary> {
  await requireSupabaseSession();
  const { data, error } = await client().rpc("casino_get_room", {
    p_room_id: roomId
  });
  if (error) { logDevError("room.get", error, { roomId }); throw new Error(error.message); }
  return data as RoomSummary;
}

export interface OnlineGameSession {
  gameId: string;
  version: number;
  gameMode: RoomMode;
  round: number;
  currentSeat: number;
  phase: string;
  message?: string;
  forfeit?: { forfeitingSeat: number; winningTeam?: number; losingTeam?: number; winningSeat?: number };
  ownSeat: number;
  ownHand: Array<{ id: string; suit: string; rank: number }>;
  ownHandCount: number;
  opponents: Array<{ seat: number; handCount: number }>;
  floor: Array<{ id: string; suit: string; rank: number }>;
  builds: Array<{ id: string; value: number; ownerSeat: number; team: number; cards: Array<{ id: string; suit: string; rank: number }> }>;
  capturedPiles: Array<{ seat: number; count: number; topCard: { id: string; suit: string; rank: number } | null }>;
  ownershipRequests: Array<{ id: string; buildId: string; requesterSeat: number; ownerSeat: number; status: "pending" | "approved" | "rejected" | "cancelled" }>;
  recoverableBuilds: Array<{ id: string; value: number; originalOwnerSeat: number; originalTeam: number; capturedBySeat: number; partnerRecoveryBlocked: boolean }>;
  deckCount: number;
}

export async function getGameSession(
  roomId: string,
  action: "start" | "get" = "get"
): Promise<OnlineGameSession> {
  await requireSupabaseSession();
  const { data, error } = await client().functions.invoke("game-session", {
    body: { roomId, action }
  });
  if (error) {
    const details = await functionErrorDetails(error, "game-session.invoke", { roomId, action });
    throw new Error(details);
  }
  return data as OnlineGameSession;
}

export async function applyGameAction(
  roomId: string,
  action: "draft" | "end-turn" | "create-build" | "top-up-build" | "capture-build" | "capture-loose" | "recover-build" | "shiya" | "request-build-transfer" | "approve-build-transfer" | "reject-build-transfer" | "forfeit",
  cardId?: string,
  combination?: { handCardIds: string[]; floorCardIds: string[]; opponentPileCardIds: string[] },
  buildId?: string,
  targetCardId?: string,
  capturedBuildId?: string
): Promise<OnlineGameSession> {
  await requireSupabaseSession();
  const { data, error } = await client().functions.invoke("game-action", {
    body: { roomId, action, cardId, buildId, targetCardId, capturedBuildId, ...(combination ?? {}) }
  });
  if (error) {
    const details = await functionErrorDetails(error, "game-action.invoke", { roomId, action });
    throw new Error(details);
  }
  return data as OnlineGameSession;
}

export async function choosePostMatch(roomId: string, choice: "rematch" | "exit"): Promise<{ resolved: boolean; room_status?: string; decided_players?: number; total_players?: number }> {
  await requireSupabaseSession();
  const { data, error } = await client().rpc("casino_choose_post_match", {
    p_room_id: roomId,
    p_choice: choice
  });
  if (error) {
    logDevError("room.post-match-choice", error, { roomId, choice });
    throw new Error(error.message);
  }
  return data as { resolved: boolean; room_status?: string; decided_players?: number; total_players?: number };
}
