import { api } from "./index";
import type { MovieResult } from "../types/movie.types";

export type RecommendationReason = {
  preferenceText: string;
  similarityScore: number;
};

/** A list change the AI chat made through a tool (mirrors the backend ChatToolAction). */
export type ChatToolAction = {
  type: "added_to_watchlist" | "marked_watched" | "rated";
  tmdbId: number;
  title: string;
  posterUrl: string | null;
  mediaType: "movie" | "tv";
  releaseYear: string;
  rating?: number;
};

export type AIMessage = {
  role: "user" | "assistant" | "system";
  content: string;
  movies?: MovieResult[];
  reasoning?: RecommendationReason[];
};

export async function getHistory(): Promise<AIMessage[]> {
  const res = await api.get("/ai/history");
  return res.data as AIMessage[];
}

export async function postHistory(
  messages: AIMessage[],
): Promise<{ success: boolean }> {
  const res = await api.post("/ai/history", { messages });
  return res.data as { success: boolean };
}

export async function aiSearch(payload: {
  messages: AIMessage[];
  shownMovieIds?: number[];
}): Promise<{
  message?: string;
  movies?: MovieResult[];
  reasoning?: RecommendationReason[];
  actions?: ChatToolAction[];
}> {
  const res = await api.post("/ai/search", payload);
  return res.data as {
    message?: string;
    movies?: MovieResult[];
    reasoning?: RecommendationReason[];
    actions?: ChatToolAction[];
  };
}

export async function watchTogether(
  friendId: number,
): Promise<{ message?: string; movies?: MovieResult[] }> {
  const res = await api.post(`/ai/watch-together/${friendId}`);
  return res.data as { message?: string; movies?: MovieResult[] };
}

export async function identifyPhoto(
  photo: File,
  note: string,
  lang: string,
): Promise<{ message?: string; movies?: MovieResult[] }> {
  const formData = new FormData();
  formData.append("photo", photo);
  if (note) formData.append("note", note);
  formData.append("lang", lang);
  const res = await api.post("/ai/identify-photo", formData, {
    headers: { "Content-Type": "multipart/form-data" },
  });
  return res.data as { message?: string; movies?: MovieResult[] };
}

export type AiUsage = {
  requestCount: number;
  totalTokens: number;
  requestLimit: number;
  tokenLimit: number;
  photoRequestCount: number;
  photoRequestLimit: number;
};

export async function getUsage(): Promise<AiUsage> {
  const res = await api.get("/ai/usage");
  return res.data as AiUsage;
}

export default {
  getHistory,
  postHistory,
  aiSearch,
  watchTogether,
  identifyPhoto,
  getUsage,
};
