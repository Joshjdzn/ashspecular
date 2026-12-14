-- Story Lab's Write next: Claude's ideas are now written to a new brief (a
-- twist on every idea, not the plain crossover). The ideas written to the
-- old brief leave play so fresh ones replace them; ones saved for later stay.
UPDATE lab_ai_ideas SET dropped_at = now(), drop_reason = 'written to the old brief; replaced with fresher ideas'
 WHERE dropped_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM lab_idea_marks m WHERE m.key = 'ai:' || lab_ai_ideas.id AND m.mark = 'save');
