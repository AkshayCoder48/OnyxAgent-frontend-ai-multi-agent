"use client";

/**
 * Per-turn skill activity tracking (PRD §8.9) — powers the compact
 * "Skill Discovery → 4 candidates → 2 selected → 2 loaded → 2 executed"
 * display without ever dumping hundreds of skills into the UI.
 */

import { create } from "zustand";

export interface SkillActivity {
  turnId: string;
  startedAt: string;
  classificationCategories: string[];
  candidates: number;
  selected: { id: string; name: string; relevance: number }[];
  loaded: string[];
  executed: { id: string; workflow: string; passed: boolean; at: string }[];
}

interface SkillActivityState {
  activities: Record<string, SkillActivity>;
  beginDiscovery: (
    turnId: string,
    input: { categories: string[]; candidates: number; selected: { id: string; name: string; relevance: number }[] },
  ) => void;
  recordLoad: (turnId: string, skillIds: string[]) => void;
  recordExecution: (
    turnId: string,
    input: { id: string; workflow: string; passed: boolean },
  ) => void;
  reset: (turnId: string) => void;
}

export const useSkillActivityStore = create<SkillActivityState>((set) => ({
  activities: {},
  beginDiscovery: (turnId, input) =>
    set((state) => ({
      activities: {
        ...state.activities,
        [turnId]: {
          turnId,
          startedAt: new Date().toISOString(),
          classificationCategories: input.categories,
          candidates: input.candidates,
          selected: input.selected,
          loaded: [],
          executed: [],
        },
      },
    })),
  recordLoad: (turnId, skillIds) =>
    set((state) => {
      const prev = state.activities[turnId];
      if (!prev) return state;
      return {
        activities: {
          ...state.activities,
          [turnId]: { ...prev, loaded: [...new Set([...prev.loaded, ...skillIds])] },
        },
      };
    }),
  recordExecution: (turnId, input) =>
    set((state) => {
      const prev = state.activities[turnId];
      if (!prev) return state;
      return {
        activities: {
          ...state.activities,
          [turnId]: {
            ...prev,
            executed: [
              ...prev.executed.filter((e) => e.id !== input.id),
              { ...input, at: new Date().toISOString() },
            ],
          },
        },
      };
    }),
  reset: (turnId) =>
    set((state) => {
      const next = { ...state.activities };
      delete next[turnId];
      return { activities: next };
    }),
}));
