import { WallTime, wallTimeMinutes, type WorkHours } from '@app/contracts';

/** ISO weekdays in the order the form shows them: Monday first. */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

export type Weekday = (typeof WEEKDAYS)[number];

/** The form's state: the switch, plus the hours kept while it is off so turning it on restores them. */
export interface WorkHoursForm {
  enabled: boolean;
  days: Weekday[];
  start: string;
  end: string;
}

/** What a user who never set working hours starts from: weekdays 9–18. */
export const DEFAULT_WORK_HOURS: WorkHours = {
  days: [1, 2, 3, 4, 5],
  start: '09:00',
  end: '18:00',
};

export function toForm(stored: WorkHours | null): WorkHoursForm {
  const hours = stored ?? DEFAULT_WORK_HOURS;
  return {
    enabled: stored !== null,
    days: hours.days.filter((day): day is Weekday => day >= 1 && day <= 7),
    start: hours.start,
    end: hours.end,
  };
}

export type WorkHoursFormError = 'daysRequired' | 'timeRequired' | 'endBeforeStart';

/** Client-side checks, the same as the contract's; the API checks again. */
export function validate(form: WorkHoursForm): WorkHoursFormError | null {
  if (!form.enabled) return null;
  if (form.days.length === 0) return 'daysRequired';
  // A cleared time field is '', which would otherwise count as midnight.
  if (!WallTime.safeParse(form.start).success || !WallTime.safeParse(form.end).success) {
    return 'timeRequired';
  }
  if (wallTimeMinutes(form.end) <= wallTimeMinutes(form.start)) return 'endBeforeStart';
  return null;
}

/** The request body: null when the switch is off ("always allowed"). */
export function toRequest(form: WorkHoursForm): { workHours: WorkHours | null } {
  if (!form.enabled) return { workHours: null };
  return {
    workHours: { days: [...form.days].sort((a, b) => a - b), start: form.start, end: form.end },
  };
}

export function toggleDay(days: Weekday[], day: Weekday): Weekday[] {
  return days.includes(day) ? days.filter((item) => item !== day) : [...days, day];
}
