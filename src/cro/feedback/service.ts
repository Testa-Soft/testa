/**
 * Feedback service — tracks liked/disliked test ideas.
 */

import type Database from "better-sqlite3";
import { feedbackRepo } from "../shared/db.js";

export interface FeedbackService {
  submit(testName: string, hypothesis: string, vote: number): void;
  listAll(): unknown[];
  getLikedContext(limit?: number): { test_name: string; hypothesis: string }[];
}

export function createFeedbackService(db: Database.Database): FeedbackService {
  return {
    submit(testName, hypothesis, vote) {
      feedbackRepo.insert(db, testName, hypothesis, vote);
    },

    listAll() {
      return feedbackRepo.listAll(db);
    },

    getLikedContext(limit = 10) {
      return feedbackRepo.getLikedRecent(db, limit);
    },
  };
}
