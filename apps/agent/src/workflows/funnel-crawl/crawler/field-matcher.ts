import type { PageSnapshotElement, PageSnapshotFormField } from '../types.js';

export interface FieldMatch {
  readonly key: string;
  readonly value: string;
  readonly confidence: number;
}

/** Default test email — can be overridden via crawl input `testEmail`. */
const DEFAULT_TEST_EMAIL = 'mbagdonas6@gmail.com';
let _testEmail = DEFAULT_TEST_EMAIL;

/** Set the test email for this crawl run. Call before first matchField(). */
export function setTestEmail(email: string): void {
  _testEmail = email;
}

/** Get the current test email. */
export function getTestEmail(): string {
  return _testEmail;
}

/**
 * Test data dictionary for auto-filling form fields during crawl.
 * Values are designed to pass common validation rules on marketing sites.
 * Note: email is accessed via getTestEmail() for configurability.
 */
const TEST_DATA: Readonly<Record<string, string>> = {
  email: DEFAULT_TEST_EMAIL, // Overridden at runtime via getTestEmail()
  name: 'Jane Smith',
  first_name: 'Jane',
  firstname: 'Jane',
  last_name: 'Smith',
  lastname: 'Smith',
  full_name: 'Jane Smith',
  fullname: 'Jane Smith',
  phone: '+15550123456',
  telephone: '+15550123456',
  mobile: '+15550123456',
  age: '28',
  gender: 'female',
  sex: 'female',
  height: '172',
  height_ft: '5',
  height_in: '8',
  height_cm: '172',
  weight: '180',
  weight_lbs: '180',
  weight_kg: '82',
  target_weight: '150',
  target_weight_lbs: '150',
  target_weight_kg: '68',
  goal_weight: '150',
  zip: '90210',
  zipcode: '90210',
  zip_code: '90210',
  postal: '90210',
  postal_code: '90210',
  city: 'Los Angeles',
  country: 'US',
  address: '123 Main St',
  birthday: '1998-01-15',
  birth_date: '1998-01-15',
  date_of_birth: '1998-01-15',
  dob: '1998-01-15',
  year: '1998',
  month: '01',
  day: '15',
  company: 'Acme Inc',
  url: 'https://example.com',
  website: 'https://example.com',
  password: 'TestP@ss123!',
};

/**
 * Pattern-based field matching — maps field hints (name, placeholder, label,
 * type) to test data keys. Ordered by specificity.
 */
const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/e[\-_]?mail/i, 'email'],
  [/first[\-_\s]?name/i, 'first_name'],
  [/last[\-_\s]?name/i, 'last_name'],
  [/full[\-_\s]?name/i, 'full_name'],
  [/\bname\b/i, 'name'],
  [/phone|tel(ephone)?|mobile|cell/i, 'phone'],
  [/^age$/i, 'age'],
  [/gender|sex/i, 'gender'],
  [/height[\-_\s]?ft|feet/i, 'height_ft'],
  [/height[\-_\s]?in|inches/i, 'height_in'],
  [/height[\-_\s]?cm|centimeter/i, 'height_cm'],
  [/^height$/i, 'height'],
  [/weight[\-_\s]?lbs|pounds/i, 'weight_lbs'],
  [/weight[\-_\s]?kg|kilogram/i, 'weight_kg'],
  [/target[\-_\s]?weight|goal[\-_\s]?weight/i, 'target_weight'],
  [/^weight$/i, 'weight'],
  [/zip[\-_\s]?code|postal[\-_\s]?code|zip|postal/i, 'zip'],
  [/^city$/i, 'city'],
  [/country/i, 'country'],
  [/address/i, 'address'],
  [/birth[\-_\s]?d(ay|ate)|dob|date[\-_\s]?of[\-_\s]?birth/i, 'birthday'],
  [/^year$/i, 'year'],
  [/^month$/i, 'month'],
  [/^day$/i, 'day'],
  [/company|organization/i, 'company'],
  [/url|website/i, 'url'],
  [/password|passwd/i, 'password'],
];

/**
 * Normalize a field identifier by lowercasing and replacing hyphens/spaces
 * with underscores, trimming leading/trailing underscores.
 */
function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[-\s]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * For multi-field forms where two inputs share a key (e.g. "current
 * weight" + "goal weight" both matching `weight_lbs`), the second match
 * should yield a *different* value so form-level validation that
 * compares them passes.
 *
 * Map of primary-key → secondary-key. When `matchField` is called with
 * `occurrence > 0` and the primary key has a secondary, the secondary
 * value is returned. Generic mechanism — applies to any form with
 * paired inputs, not just bioma's quiz.
 */
const SECONDARY_KEY: Readonly<Record<string, string>> = {
  weight_lbs: 'target_weight_lbs',
  weight_kg: 'target_weight_kg',
  weight: 'target_weight',
  // password / email duplicates intentionally use the SAME value (these
  // are typically "confirm password" / "confirm email" fields where the
  // second input must match the first). No entry here = same value.
};

/**
 * Try to match a form field to our test data dictionary.
 * Returns null if no match is found.
 *
 * `occurrence` is the 0-based index of how many times the same key has
 * already been matched in this snapshot. When >0 and the key has a
 * known sequel (e.g. weight → target_weight), returns the alternative.
 */
export function matchField(
  field: Pick<PageSnapshotFormField, 'name' | 'placeholder' | 'type'> & {
    readonly label?: string;
  },
  occurrence: number = 0,
): FieldMatch | null {
  const name = field.name ?? '';
  const placeholder = field.placeholder ?? '';
  const label = (field as { label?: string }).label ?? '';
  const type = field.type ?? '';

  // Build runtime data with the configured email
  const runtimeData: Readonly<Record<string, string>> = { ...TEST_DATA, email: _testEmail };

  // Resolve the value for a given key, preferring the secondary key when
  // this is the 2nd+ occurrence of the same key in the snapshot. Used
  // for paired inputs like "current weight" + "goal weight".
  const resolveValue = (key: string): string | undefined => {
    if (occurrence > 0) {
      const altKey = SECONDARY_KEY[key];
      if (altKey) {
        const altValue = runtimeData[altKey];
        if (altValue !== undefined) return altValue;
      }
    }
    return runtimeData[key];
  };

  // Strategy 1: Exact name match (case-insensitive, normalized)
  if (name) {
    const normalized = normalize(name);
    const value = resolveValue(normalized);
    if (value !== undefined) {
      return { key: normalized, value, confidence: 1.0 };
    }
  }

  // Strategy 2: Pattern match on name
  if (name) {
    for (const [pattern, key] of PATTERNS) {
      if (pattern.test(name)) {
        const value = resolveValue(key);
        if (value !== undefined) {
          return { key, value, confidence: 0.9 };
        }
      }
    }
  }

  // Strategy 3: Pattern match on placeholder
  if (placeholder) {
    for (const [pattern, key] of PATTERNS) {
      if (pattern.test(placeholder)) {
        const value = resolveValue(key);
        if (value !== undefined) {
          return { key, value, confidence: 0.8 };
        }
      }
    }
  }

  // Strategy 4: Pattern match on label
  if (label) {
    for (const [pattern, key] of PATTERNS) {
      if (pattern.test(label)) {
        const value = resolveValue(key);
        if (value !== undefined) {
          return { key, value, confidence: 0.8 };
        }
      }
    }
  }

  // Strategy 5: Input type match
  if (type === 'email') {
    return { key: 'email', value: _testEmail, confidence: 0.7 };
  }
  if (type === 'tel') {
    return { key: 'phone', value: runtimeData.phone!, confidence: 0.7 };
  }
  if (type === 'url') {
    return { key: 'url', value: runtimeData.url!, confidence: 0.7 };
  }
  if (type === 'password') {
    return { key: 'password', value: runtimeData.password!, confidence: 0.7 };
  }
  if (type === 'number') {
    // Could be age, weight, height — try name/placeholder patterns
    // Already tried above; fall through to no match
  }

  return null;
}

/**
 * Attempt to match a snapshot element (button/option) to a fillable value.
 * Used for quiz options where the "field" is actually a clickable element.
 */
export function matchElement(
  element: Pick<PageSnapshotElement, 'text' | 'tag' | 'type'>,
): FieldMatch | null {
  // For elements, we don't auto-fill — they're click targets
  // This function exists for completeness but returns null
  // The recipe system handles element clicks directly
  void element;
  return null;
}
