import { Image } from "expo-image";
import { useState, type ReactNode } from "react";

export function SiteIcon({ uris, size, fallback }: {
  uris: string[];
  size: number;
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const uri = uris.find((candidate) => !failed.includes(candidate));
  if (!uri) return fallback;
  return (
    <Image
      key={uri}
      source={{ uri }}
      onError={() => setFailed((previous) => [...previous.filter((u) => uris.includes(u)), uri])}
      style={{ width: size, height: size, borderRadius: size / 2 }}
    />
  );
}
