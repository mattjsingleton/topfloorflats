// Guess which website platform an agent site runs on, so one learned spec can
// be reused across every agent on the same template. Unknown sites get a
// per-domain key and their own spec.

const MARKERS: Array<[platform: string, re: RegExp]> = [
  ["reapit", /reapit|propertyfile|rps\.reapit|reapit\.net/i],
  ["alto", /alto\.zoopla|vebra|vebraalto|altoagent/i],
  ["jupix", /jupix/i],
  ["street", /street\.co\.uk|streetcdn|street-group/i],
  ["expertagent", /expertagent|expert-agent/i],
  ["dezrez", /dezrez|rezi\.cloud/i],
  ["agentsinsight", /agentsinsight/i],
  ["starberry", /starberry/i],
  ["homeflow", /homeflow/i],
  ["propertyhive", /propertyhive|property-hive/i],
  ["eurolink", /eurolink|veco/i],
];

export function fingerprint(html: string, url: string): string {
  for (const [platform, re] of MARKERS) if (re.test(html)) return platform;
  return `custom:${new URL(url).hostname.replace(/^www\./, "")}`;
}
