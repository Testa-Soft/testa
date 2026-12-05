/**
 * Simple prompt template with variable substitution.
 * Variables are denoted by {{variableName}}.
 */
export function renderPrompt(
  template: string,
  variables: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    const value = variables[key];
    if (value === undefined) {
      throw new Error(`Missing template variable: ${key}`);
    }
    return value;
  });
}

/**
 * Create a reusable prompt template function.
 */
export function createPromptTemplate(
  template: string,
): (variables: Record<string, string>) => string {
  return (variables) => renderPrompt(template, variables);
}
