// Имитация TomTom для тестов и локального запуска: отвечает в том же формате, что настоящий сервис.
export function fakeTomTom(log: string[] = []) {
  return async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    log.push(url.pathname);
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    const p = url.pathname;
    if (p.startsWith("/routing/1/calculateRoute/")) {
      const [a, b] = decodeURIComponent(p.split("/")[4]).split(":").map((s) => s.split(",").map(Number));
      const alts = Number(url.searchParams.get("maxAlternatives") || 0);
      const line = (bend: number) => {
        const pts = [];
        for (let i = 0; i <= 60; i++) {
          const t = i / 60, k = Math.sin(Math.PI * t) * bend;
          pts.push({ latitude: a[0] + (b[0] - a[0]) * t + k, longitude: a[1] + (b[1] - a[1]) * t - k });
        }
        return pts;
      };
      const route = (bend: number, time: number, delay: number) => ({
        summary: { lengthInMeters: 6800 + bend * 1e5, travelTimeInSeconds: time, trafficDelayInSeconds: delay, noTrafficTravelTimeInSeconds: time - delay },
        legs: [{ points: line(bend) }],
        sections: delay ? [{ sectionType: "TRAFFIC", startPointIndex: 20, endPointIndex: 32, magnitudeOfDelay: 2, delayInSeconds: delay, simpleCategory: "JAM" }] : [],
      });
      const routes = [route(0, 1080, 240), route(0.004, 1140, 0), route(-0.004, 1200, 60)].slice(0, 1 + Math.min(2, alts));
      return json({ routes });
    }
    if (p.startsWith("/search/2/reverseGeocode/")) {
      return json({ addresses: [{ address: { streetNameAndNumber: "вулиця Тестова, 1", municipalitySubdivision: "Центральний", municipality: "Дніпро" } }] });
    }
    if (p.startsWith("/search/2/search/")) {
      const q = decodeURIComponent(p.split("/")[4]).replace(/\.json$/, "");
      return json({
        results: [
          { poi: { name: q + " — ТЦ Мост-Сіті" }, address: { streetNameAndNumber: "вулиця Глінки, 2", municipalitySubdivision: "Центральний" }, position: { lat: 48.4655, lon: 35.0475 } },
          { address: { streetNameAndNumber: "проспект Яворницького, " + q.length, municipalitySubdivision: "Центральний" }, position: { lat: 48.4620, lon: 35.0400 } },
          { address: { streetNameAndNumber: "Київ, Хрещатик, 1" }, position: { lat: 50.45, lon: 30.52 } }, // за городом — должен отфильтроваться
        ],
      });
    }
    return new Response("not found", { status: 404 });
  };
}
