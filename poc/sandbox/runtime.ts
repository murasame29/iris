// Operator-owned configuration. A Run can select an approved profile, never
// an arbitrary RuntimeClass, command, annotation or provider credential.
type Operation = "exec" | "logs";
export type RuntimeProfile = Readonly<{
  runtimeClassName: string | null;
  operations: readonly Operation[];
}>;

type RuntimeFields = { runtimeClassName?: string };

function validClass(name: unknown): name is string {
  return typeof name === "string" && name.length <= 253 && name.split(".").every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

// Resolve only the Kubernetes fields. Provisioning, policy generation and
// verification of the running workload remain the adapter's responsibility.
export function runtimeFields(approved: ReadonlyMap<string, RuntimeProfile>,
    selected: string | undefined, required: readonly Operation[]): RuntimeFields {
  const key = selected === undefined ? "default" : selected;
  const profile = key && approved.get(key);
  if (!profile || !Array.isArray(profile.operations) || !required.every(op => profile.operations.includes(op))) {
    throw Error("Runtime profile unavailable or missing a required operation");
  }
  const name = profile.runtimeClassName;
  if (key === "default" && name === null) return {};
  if (!validClass(name)) throw Error("Invalid runtime class");
  return { runtimeClassName: name };
}

// Admission must require the same class (or omission) as the approved template.
export function runtimeConstraint({ runtimeClassName: name }: RuntimeFields) {
  if (name === undefined) return "!has(object.spec.runtimeClassName)";
  if (!validClass(name)) throw Error("Invalid runtime class");
  return "has(object.spec.runtimeClassName) && object.spec.runtimeClassName == '" + name + "'";
}
