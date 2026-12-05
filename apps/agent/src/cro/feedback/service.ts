/**
 * Feedback service — tracks liked/disliked test ideas.
 */

import { type Db, feedbackRepo } from '../shared/db.js';

export interface FeedbackService {
  submit(testName: string, hypothesis: string, vote: number): Promise<void>;
  listAll(): Promise<unknown[]>;
  getLikedContext(limit?: number): Promise<{ test_name: string; hypothesis: string }[]>;
}

export function createFeedbackService(db: Db): FeedbackService {
  return {
    async submit(testName, hypothesis, vote) {
      await feedbackRepo.insert(db, testName, hypothesis, vote);
    },

    async listAll() {
      return feedbackRepo.listAll(db);
    },

    async getLikedContext(limit = 10) {
      return feedbackRepo.getLikedRecent(db, limit);
    },
  };
}
