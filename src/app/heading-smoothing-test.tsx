import { Accelerometer } from "expo-sensors";
import * as Location from "expo-location";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";

/**
 * MI12 — V2.2a : réduction des oscillations du cap pendant la marche.
 * Quatre trajectoires, construites à partir des MEMES pas détectés et de
 * la MEME longueur fixe de 0,70 m :
 *  1) Raw : cap iOS au moment de la détection du pas.
 *  2) Step mean : moyenne circulaire des observations iOS reçues
 *     depuis le dernier pas détecté.
 *  3) 3 steps : moyenne circulaire des 3 derniers caps « step mean ».
 *  4) Adaptatif : 3 steps en ligne droite, cap par pas lors des virages.
 *     Après une pause + changement de cap, utiliser le cap iOS récent
 *     pour le premier pas de reprise. Tous les seuils restent exploratoires.
 *
 * ATTENTION : Location.watchHeadingAsync n'offre pas de cadence fixe.
 * Le nombre d'observations de cap par pas est donc enregistré pour
 * vérifier si la moyenne par cycle est réellement informative.
 */

const STEP_LENGTH_M = 0.7;
const ACC_INTERVAL_MS = 20;
const PEAK_THRESHOLD = 0.12;
const REARM_THRESHOLD = 0.02;
const MIN_STEP_INTERVAL_MS = 330;
const MOVING_AVERAGE_SIZE = 5;
const THREE_STEP_WINDOW = 3;
const TURN_THRESHOLD_DEG = 12; // choix exploratoire fondé sur les 6 essais V2.2a
const TURN_HOLD_STEPS = 2; // transition de deux pas lors d’un virage continu
const PAUSE_INTERVAL_MS = 1200; // intervalle long entre deux pas (hypothèse exploratoire)

const ORIGIN: Position = { x: 0, y: 0 };
const COLORS = { raw: "#2563eb", step: "#ea580c", smooth: "#9333ea", adaptive: "#0f766e" };

type Position = { x: number; y: number };
type Model = "raw" | "step" | "smooth" | "adaptive";
type Mode = "ligne" | "virage";
type StepRecord = {
  index: number;
  timeMs: number;
  headingSamples: number;
  rawHeading: number;
  stepMeanHeading: number;
  smoothHeading: number;
  adaptiveHeading: number;
  turnDetected: boolean;
  turnDifferenceDeg: number;
  adaptiveMode: "virage" | "lissage" | "reprise";
  interStepMs: number | null;
  rawTurnDifferenceDeg: number;
  pauseTurnDetected: boolean;
  rawX: number;
  rawY: number;
  stepX: number;
  stepY: number;
  smoothX: number;
  smoothY: number;
  adaptiveX: number;
  adaptiveY: number;
};
type Metrics = {
  headingDeviationDeg: number | null;
  lateralRmsM: number | null;
  endpointX: number;
  endpointY: number;
};
type Trial = {
  id: number;
  mode: Mode;
  steps: StepRecord[];
  meanObservationsPerStep: number;
  durationS: number;
  raw: Metrics;
  step: Metrics;
  smooth: Metrics;
  adaptive: Metrics;
  turnEvents: number;
  pauseTurnEvents: number;
};

function norm360(deg: number) {
  return ((deg % 360) + 360) % 360;
}
function signedDifference(a: number, b: number) {
  return ((a - b + 540) % 360) - 180;
}
function circularMean(values: number[]): number | null {
  if (values.length === 0) return null;
  let x = 0;
  let y = 0;
  for (const deg of values) {
    const theta = (deg * Math.PI) / 180;
    x += Math.cos(theta);
    y += Math.sin(theta);
  }
  // An ambiguous mean (opposite directions) must not be used for navigation.
  if (Math.hypot(x, y) < 1e-7) return null;
  return norm360((Math.atan2(y, x) * 180) / Math.PI);
}
function nextPosition(p: Position, heading: number): Position {
  const theta = (heading * Math.PI) / 180;
  return {
    x: p.x + STEP_LENGTH_M * Math.sin(theta),
    y: p.y + STEP_LENGTH_M * Math.cos(theta),
  };
}
function metricHeadingDeviation(headings: number[]): number | null {
  if (headings.length < 2) return null;
  const mean = circularMean(headings);
  if (mean === null) return null;
  return Math.sqrt(
    headings.reduce((total, h) => total + signedDifference(h, mean) ** 2, 0) /
      headings.length
  );
}
function metricLateralRms(points: Position[]): number | null {
  // Indicateur de rectitude seulement (pas une erreur de position absolue).
  if (points.length < 3) return null;
  const end = points[points.length - 1];
  const distance = Math.hypot(end.x, end.y);
  if (distance < 0.1) return null; // Boucle/retour : axe départ-fin ambigu.
  const residuals = points.map((p) => (end.x * p.y - end.y * p.x) / distance);
  return Math.sqrt(residuals.reduce((sum, d) => sum + d * d, 0) / points.length);
}
function getMetrics(model: Model, steps: StepRecord[]): Metrics {
  const headingKey = model === "raw" ? "rawHeading" : model === "step" ? "stepMeanHeading" : model === "smooth" ? "smoothHeading" : "adaptiveHeading";
  const xKey = model === "raw" ? "rawX" : model === "step" ? "stepX" : model === "smooth" ? "smoothX" : "adaptiveX";
  const yKey = model === "raw" ? "rawY" : model === "step" ? "stepY" : model === "smooth" ? "smoothY" : "adaptiveY";
  const points = [ORIGIN, ...steps.map((s) => ({ x: s[xKey], y: s[yKey] }))];
  const end = points[points.length - 1];
  return {
    headingDeviationDeg: metricHeadingDeviation(steps.map((s) => s[headingKey])),
    lateralRmsM: metricLateralRms(points),
    endpointX: end.x,
    endpointY: end.y,
  };
}
function display(value: number | null, digits = 2) {
  return value === null ? "--" : value.toFixed(digits);
}

function Trajectories({ traces }: { traces: Record<Model, Position[]> }) {
  const { width } = useWindowDimensions();
  const size = Math.max(220, Math.min(width - 64, 350));
  const center = size / 2;
  const all = [...traces.raw, ...traces.step, ...traces.smooth, ...traces.adaptive];
  const extent = Math.max(5, ...all.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))));
  const scale = (size - 32) / (2.4 * extent);
  function pixel(p: Position) {
    return { x: center + p.x * scale, y: center - p.y * scale };
  }
  function lines(points: Position[], color: string) {
    return points.slice(1).map((p, i) => {
      const a = pixel(points[i]);
      const b = pixel(p);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy);
      return (
        <View
          key={`${color}-${i}`}
          style={{
            position: "absolute",
            left: (a.x + b.x - length) / 2,
            top: (a.y + b.y) / 2 - 1.5,
            width: length,
            height: 3,
            borderRadius: 2,
            backgroundColor: color,
            transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }],
          }}
        />
      );
    });
  }
  return (
    <View style={styles.card}>
      <Text style={styles.section}>Trajectoires comparées (Est–Nord)</Text>
      <View style={[styles.plot, { width: size, height: size }]}>
        <View style={{ position: "absolute", left: center, width: 1, height: size, backgroundColor: "#cbd5e1" }} />
        <View style={{ position: "absolute", top: center, width: size, height: 1, backgroundColor: "#cbd5e1" }} />
        {lines(traces.raw, COLORS.raw)}
        {lines(traces.step, COLORS.step)}
        {lines(traces.smooth, COLORS.smooth)}
        {lines(traces.adaptive, COLORS.adaptive)}
        <View style={{ position: "absolute", left: center - 5, top: center - 5, width: 10, height: 10, borderRadius: 5, backgroundColor: "#16a34a" }} />
      </View>
      <Text style={styles.note}>🔵 Brut · 🟠 Par pas · 🟣 3 pas · 🟢 Départ</Text>
      <Text style={[styles.note, { color: COLORS.adaptive }]}>● Vert foncé : lissage adaptatif (V2.2a)</Text>
      <Text style={styles.note}>Échelle : ±{(1.2 * extent).toFixed(1)} m</Text>
    </View>
  );
}

export default function HeadingSmoothingTest() {
  const [status, setStatus] = useState("Initialisation des capteurs...");
  const [running, setRunning] = useState(false);
  const [mode, setMode] = useState<Mode>("ligne");
  const [heading, setHeading] = useState<number | null>(null);
  const [stepCount, setStepCount] = useState(0);
  const [headingObservations, setHeadingObservations] = useState(0);
  const [lastHeadings, setLastHeadings] = useState<[number, number, number, number] | null>(null);
  const [traces, setTraces] = useState<Record<Model, Position[]>>({ raw: [ORIGIN], step: [ORIGIN], smooth: [ORIGIN], adaptive: [ORIGIN] });
  const [adaptiveMode, setAdaptiveMode] = useState<"virage" | "lissage" | "reprise">("lissage");
  const [turnEvents, setTurnEvents] = useState(0);
  const [trials, setTrials] = useState<Trial[]>([]);
  const [saved, setSaved] = useState(false);
  const [durationS, setDurationS] = useState(0);

  const runningRef = useRef(false);
  const headingRef = useRef<number | null>(null);
  const accSamplesRef = useRef<number[]>([]);
  const armedRef = useRef(true);
  const lastStepMsRef = useRef<number | null>(null);
  const firstStepMsRef = useRef<number | null>(null);
  const startMsRef = useRef<number | null>(null);
  const endMsRef = useRef<number | null>(null);
  const headingBufferRef = useRef<number[]>([]);
  const recentStepHeadingsRef = useRef<number[]>([]);
  const previousStepMeanRef = useRef<number | null>(null);
  const previousRawHeadingRef = useRef<number | null>(null);
  const turnHoldRef = useRef(0);
  const turnEventsRef = useRef(0);
  const pauseTurnEventsRef = useRef(0);
  const observationsRef = useRef(0);
  const recordsRef = useRef<StepRecord[]>([]);
  const positionsRef = useRef<Record<Model, Position>>({ raw: ORIGIN, step: ORIGIN, smooth: ORIGIN, adaptive: ORIGIN });
  const tracesRef = useRef<Record<Model, Position[]>>({ raw: [ORIGIN], step: [ORIGIN], smooth: [ORIGIN], adaptive: [ORIGIN] });
  const modeRef = useRef<Mode>("ligne");

  function resetCurrent() {
    runningRef.current = false;
    setRunning(false);
    accSamplesRef.current = [];
    armedRef.current = true;
    lastStepMsRef.current = null;
    firstStepMsRef.current = null;
    startMsRef.current = null;
    endMsRef.current = null;
    headingBufferRef.current = [];
    recentStepHeadingsRef.current = [];
    previousStepMeanRef.current = null;
    previousRawHeadingRef.current = null;
    turnHoldRef.current = 0;
    turnEventsRef.current = 0;
    pauseTurnEventsRef.current = 0;
    observationsRef.current = 0;
    recordsRef.current = [];
    positionsRef.current = { raw: ORIGIN, step: ORIGIN, smooth: ORIGIN, adaptive: ORIGIN };
    tracesRef.current = { raw: [ORIGIN], step: [ORIGIN], smooth: [ORIGIN], adaptive: [ORIGIN] };
    setTraces({ raw: [ORIGIN], step: [ORIGIN], smooth: [ORIGIN], adaptive: [ORIGIN] });
    setAdaptiveMode("lissage");
    setTurnEvents(0);
    setStepCount(0);
    setHeadingObservations(0);
    setLastHeadings(null);
    setDurationS(0);
    setSaved(false);
    setStatus("Prêt pour un nouvel essai");
  }
  function start() {
    if (headingRef.current === null) {
      setStatus("En attente du cap magnétique iOS...");
      return;
    }
    resetCurrent();
    startMsRef.current = Date.now();
    runningRef.current = true;
    setRunning(true);
    setStatus("Mesure en cours...");
  }
  function stop() {
    if (!runningRef.current) return;
    endMsRef.current = Date.now();
    runningRef.current = false;
    setRunning(false);
    setDurationS((endMsRef.current - (startMsRef.current ?? endMsRef.current)) / 1000);
    setStatus("Essai terminé — enregistrer les résultats");
  }
  function saveTrial() {
    if (runningRef.current) {
      Alert.alert("Essai en cours", "Appuyez d'abord sur Stop.");
      return;
    }
    if (saved) return;
    if (!endMsRef.current || recordsRef.current.length < 2) {
      Alert.alert("Mesures insuffisantes", "Effectuez au moins deux pas puis appuyez sur Stop.");
      return;
    }
    const steps = recordsRef.current.map((s) => ({ ...s }));
    const nSamples = steps.reduce((sum, s) => sum + s.headingSamples, 0);
    const trial: Trial = {
      id: trials.length + 1,
      mode: modeRef.current,
      steps,
      meanObservationsPerStep: nSamples / steps.length,
      durationS: (endMsRef.current - (startMsRef.current ?? endMsRef.current)) / 1000,
      raw: getMetrics("raw", steps),
      step: getMetrics("step", steps),
      smooth: getMetrics("smooth", steps),
      adaptive: getMetrics("adaptive", steps),
      turnEvents: steps.filter((s) => s.turnDetected).length,
      pauseTurnEvents: steps.filter((s) => s.pauseTurnDetected).length,
    };
    setTrials((previous) => [...previous, trial]);
    setSaved(true);
    setStatus(`Essai ${trial.id} enregistré`);
  }
  async function exportCSV(kind: "summary" | "steps") {
    if (trials.length === 0) {
      Alert.alert("Aucun essai", "Enregistrez d'abord un essai.");
      return;
    }
    let csv: string;
    if (kind === "summary") {
      csv = [
        "Essai,Mode,Pas,Duree_start_stop_s,Obs_cap_par_pas,Deviation_cap_brut_deg,Deviation_cap_pas_deg,Deviation_cap_3pas_deg,Rectitude_RMS_brut_m,Rectitude_RMS_pas_m,Rectitude_RMS_3pas_m,Fin_brut_x_m,Fin_brut_y_m,Fin_pas_x_m,Fin_pas_y_m,Fin_3pas_x_m,Fin_3pas_y_m,Deviation_cap_adaptatif_deg,Rectitude_RMS_adaptatif_m,Fin_adaptatif_x_m,Fin_adaptatif_y_m,Evenements_rotation,Reprises_apres_pause",
        ...trials.map((t) => [
          t.id, t.mode, t.steps.length, t.durationS.toFixed(3), t.meanObservationsPerStep.toFixed(3),
          display(t.raw.headingDeviationDeg, 4), display(t.step.headingDeviationDeg, 4), display(t.smooth.headingDeviationDeg, 4),
          display(t.raw.lateralRmsM, 4), display(t.step.lateralRmsM, 4), display(t.smooth.lateralRmsM, 4),
          t.raw.endpointX.toFixed(4), t.raw.endpointY.toFixed(4),
          t.step.endpointX.toFixed(4), t.step.endpointY.toFixed(4),
          t.smooth.endpointX.toFixed(4), t.smooth.endpointY.toFixed(4),
          display(t.adaptive.headingDeviationDeg, 4), display(t.adaptive.lateralRmsM, 4),
          t.adaptive.endpointX.toFixed(4), t.adaptive.endpointY.toFixed(4), t.turnEvents, t.pauseTurnEvents,
        ].join(",")),
      ].join("\n");
    } else {
      csv = [
        "Essai,Mode,Pas,Temps_ms,Observations_cap,Cap_brut_deg,Cap_moyen_cycle_deg,Cap_moyen_3pas_deg,Brut_X_m,Brut_Y_m,Par_pas_X_m,Par_pas_Y_m,Trois_pas_X_m,Trois_pas_Y_m,Cap_adaptatif_deg,Delta_cap_cycle_deg,Rotation_detectee,Mode_adaptatif,Adaptatif_X_m,Adaptatif_Y_m,Intervalle_pas_ms,Delta_cap_brut_deg,Reprise_apres_pause",
        ...trials.flatMap((t) => t.steps.map((s) => [
          t.id, t.mode, s.index, s.timeMs, s.headingSamples,
          s.rawHeading.toFixed(4), s.stepMeanHeading.toFixed(4), s.smoothHeading.toFixed(4),
          s.rawX.toFixed(4), s.rawY.toFixed(4), s.stepX.toFixed(4), s.stepY.toFixed(4),
          s.smoothX.toFixed(4), s.smoothY.toFixed(4),
          s.adaptiveHeading.toFixed(4), s.turnDifferenceDeg.toFixed(4), s.turnDetected ? 1 : 0,
          s.adaptiveMode, s.adaptiveX.toFixed(4), s.adaptiveY.toFixed(4),
          s.interStepMs ?? "", s.rawTurnDifferenceDeg.toFixed(4), s.pauseTurnDetected ? 1 : 0,
        ].join(","))),
      ].join("\n");
    }
    try {
      await Share.share({ title: "MI12 — V2.2a", message: csv });
    } catch (error) {
      Alert.alert("Export impossible", String(error));
    }
  }

  useEffect(() => {
    let mounted = true;
    let accelerometerSubscription: ReturnType<typeof Accelerometer.addListener> | undefined;
    let headingSubscription: Location.LocationSubscription | undefined;

    async function initialize() {
      try {
        const available = await Accelerometer.isAvailableAsync();
        if (!mounted) return;
        if (!available) {
          setStatus("Accéléromètre indisponible");
          return;
        }
        const permission = await Location.requestForegroundPermissionsAsync();
        if (!mounted) return;
        if (!permission.granted) {
          setStatus("Autorisation du cap iOS refusée");
          return;
        }
        const sub = await Location.watchHeadingAsync(({ magHeading }) => {
          if (!mounted) return;
          if (!Number.isFinite(magHeading) || magHeading < 0) return;
          const value = norm360(magHeading);
          headingRef.current = value;
          setHeading(value);
          if (runningRef.current) {
            headingBufferRef.current.push(value);
            observationsRef.current += 1;
          }
        });
        if (!mounted) {
          sub.remove();
          return;
        }
        headingSubscription = sub;
        Accelerometer.setUpdateInterval(ACC_INTERVAL_MS);
        accelerometerSubscription = Accelerometer.addListener(({ x, y, z }) => {
          if (!mounted || !runningRef.current) return;
          const samples = accSamplesRef.current;
          samples.push(Math.hypot(x, y, z) - 1);
          if (samples.length > MOVING_AVERAGE_SIZE) samples.shift();
          const filtered = samples.reduce((sum, a) => sum + a, 0) / samples.length;
          if (filtered <= REARM_THRESHOLD) armedRef.current = true;
          const now = Date.now();
          const last = lastStepMsRef.current;
          if (!(armedRef.current && filtered >= PEAK_THRESHOLD &&
            (last === null || now - last >= MIN_STEP_INTERVAL_MS))) return;
          armedRef.current = false;
          const interStepMs = last === null ? null : now - last;
          lastStepMsRef.current = now;
          if (firstStepMsRef.current === null) firstStepMsRef.current = now;
          const rawHeading = headingRef.current;
          if (rawHeading === null) return;

          // Données reçues depuis le dernier pas; ne pas confondre cette
          // fenêtre avec un cycle biomécanique complet du pied.
          const buffer = headingBufferRef.current;
          const observations = buffer.length;
          const stepMeanHeading = circularMean(buffer) ?? rawHeading;
          headingBufferRef.current = [];
          recentStepHeadingsRef.current.push(stepMeanHeading);
          if (recentStepHeadingsRef.current.length > THREE_STEP_WINDOW) {
            recentStepHeadingsRef.current.shift();
          }
          const smoothHeading = circularMean(recentStepHeadingsRef.current) ?? stepMeanHeading;

          // V2.2a : detecter une pause suivie d'un changement d'orientation.
          // Le cap iOS recent reflete mieux l'instant de reprise qu'une
          // moyenne incluant l'arret et la rotation (essai precedent : 2,57 s).
          // Cela suppose que le telephone reste oriente vers la marche.
          // On ne sait PAS distinguer la rotation du telephone seul (V2.2b).
          const previousMean = previousStepMeanRef.current;
          const previousRaw = previousRawHeadingRef.current;
          const turnDifferenceDeg = previousMean === null ? 0 :
            Math.abs(signedDifference(stepMeanHeading, previousMean));
          const rawTurnDifferenceDeg = previousRaw === null ? 0 :
            Math.abs(signedDifference(rawHeading, previousRaw));
          const hasNewHeading = observations > 0;
          const pauseTurnDetected = hasNewHeading &&
            interStepMs !== null && interStepMs >= PAUSE_INTERVAL_MS &&
            previousRaw !== null && rawTurnDifferenceDeg >= TURN_THRESHOLD_DEG;
          const turnDetected = hasNewHeading && previousMean !== null &&
            (turnDifferenceDeg >= TURN_THRESHOLD_DEG || pauseTurnDetected);
          previousStepMeanRef.current = stepMeanHeading;
          previousRawHeadingRef.current = rawHeading;

          if (turnDetected) {
            turnHoldRef.current = TURN_HOLD_STEPS;
            turnEventsRef.current += 1;
          }
          if (pauseTurnDetected) {
            pauseTurnEventsRef.current += 1;
            // Oublier les anciens caps du virage : sinon la moyenne de
            // trois pas continuerait a melanger les deux couloirs.
            recentStepHeadingsRef.current = [rawHeading];
          }
          const isTransition = turnDetected || turnHoldRef.current > 0;
          const currentAdaptiveMode: "virage" | "lissage" | "reprise" =
            pauseTurnDetected ? "reprise" : isTransition ? "virage" : "lissage";
          const adaptiveHeading = pauseTurnDetected ? rawHeading :
            isTransition ? stepMeanHeading : smoothHeading;
          if (turnHoldRef.current > 0) turnHoldRef.current -= 1;

          const nextRaw = nextPosition(positionsRef.current.raw, rawHeading);
          const nextStep = nextPosition(positionsRef.current.step, stepMeanHeading);
          const nextSmooth = nextPosition(positionsRef.current.smooth, smoothHeading);
          const nextAdaptive = nextPosition(positionsRef.current.adaptive, adaptiveHeading);
          positionsRef.current = { raw: nextRaw, step: nextStep, smooth: nextSmooth, adaptive: nextAdaptive };
          const updated = {
            raw: [...tracesRef.current.raw, nextRaw],
            step: [...tracesRef.current.step, nextStep],
            smooth: [...tracesRef.current.smooth, nextSmooth],
            adaptive: [...tracesRef.current.adaptive, nextAdaptive],
          };
          tracesRef.current = updated;
          const index = recordsRef.current.length + 1;
          recordsRef.current.push({
            index, timeMs: now, headingSamples: observations, rawHeading, stepMeanHeading, smoothHeading,
            adaptiveHeading, turnDetected, turnDifferenceDeg, adaptiveMode: currentAdaptiveMode,
            interStepMs, rawTurnDifferenceDeg, pauseTurnDetected,
            rawX: nextRaw.x, rawY: nextRaw.y,
            stepX: nextStep.x, stepY: nextStep.y,
            smoothX: nextSmooth.x, smoothY: nextSmooth.y,
            adaptiveX: nextAdaptive.x, adaptiveY: nextAdaptive.y,
          });
          setStepCount(index);
          setHeadingObservations(observationsRef.current);
          setLastHeadings([rawHeading, stepMeanHeading, smoothHeading, adaptiveHeading]);
          setAdaptiveMode(currentAdaptiveMode);
          setTurnEvents(turnEventsRef.current);
          setTraces(updated);
        });
        if (mounted) setStatus("Prêt — choisir un parcours puis Start");
      } catch (error) {
        if (mounted) setStatus(`Erreur capteurs : ${String(error)}`);
      }
    }
    initialize();
    return () => {
      mounted = false;
      runningRef.current = false;
      accelerometerSubscription?.remove();
      headingSubscription?.remove();
    };
  }, []);

  const records = recordsRef.current;
  const preview = {
    raw: getMetrics("raw", records),
    step: getMetrics("step", records),
    smooth: getMetrics("smooth", records),
    adaptive: getMetrics("adaptive", records),
  };
  const avgSamples = stepCount ? headingObservations / stepCount : null;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>V2.2a — Lissage adaptatif du cap</Text>
      <Text style={styles.status}>{status}</Text>

      <View style={styles.card}>
        <Text style={styles.section}>Parcours de test</Text>
        <View style={styles.row}>
          {(["ligne", "virage"] as Mode[]).map((m) => (
            <Pressable
              key={m}
              disabled={running}
              style={[styles.modeButton, mode === m && styles.modeSelected]}
              onPress={() => { setMode(m); modeRef.current = m; }}
            >
              <Text style={[styles.modeText, mode === m && styles.modeSelectedText]}>
                {m === "ligne" ? "Ligne droite" : "Avec virage"}
              </Text>
            </Pressable>
          ))}
        </View>
        <Text style={styles.note}>Même longueur de pas pour les 4 méthodes : 0,70 m. Rotation ≥ {TURN_THRESHOLD_DEG}°; reprise après pause ≥ {(PAUSE_INTERVAL_MS / 1000).toFixed(1)} s et rotation ≥ {TURN_THRESHOLD_DEG}° (seuils exploratoires).</Text>
      </View>

      <View style={styles.row}>
        <Pressable style={[styles.button, { backgroundColor: running ? "#dc2626" : "#16a34a" }]} onPress={running ? stop : start}>
          <Text style={styles.buttonText}>{running ? "Stop" : "Start"}</Text>
        </Pressable>
        <Pressable style={[styles.button, { backgroundColor: "#64748b" }]} onPress={resetCurrent}>
          <Text style={styles.buttonText}>Reset</Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.section}>Mesures en temps réel</Text>
        <Text style={styles.measure}>Pas détectés : {stepCount}</Text>
        <Text style={styles.measure}>Distance estimée : {(stepCount * STEP_LENGTH_M).toFixed(2)} m</Text>
        <Text style={styles.measure}>Cap iOS actuel : {heading === null ? "--" : `${heading.toFixed(1)}°`}</Text>
        <Text style={styles.measure}>Durée Start–Stop : {durationS.toFixed(2)} s</Text>
        <Text style={styles.measure}>Observations iOS par pas : {display(avgSamples)}</Text>
        <Text style={styles.note}>Si cette valeur est proche de 0–1, la moyenne par cycle n'ajoute pratiquement aucune information.</Text>
        <Text style={styles.measure}>Mode adaptatif : {adaptiveMode === "reprise" ? "Reprise après pause — cap iOS récent" : adaptiveMode === "virage" ? "Transition — cap par pas" : "Lissage — moyenne 3 pas"}</Text>
        <Text style={styles.measure}>Variations franches détectées : {turnEvents} (dont reprises après pause : {recordsRef.current.filter((s) => s.pauseTurnDetected).length})</Text>
        {lastHeadings && (
          <View style={styles.headingValues}>
            <Text style={[styles.headingValue, { color: COLORS.raw }]}>Brut : {lastHeadings[0].toFixed(1)}°</Text>
            <Text style={[styles.headingValue, { color: COLORS.step }]}>Par pas : {lastHeadings[1].toFixed(1)}°</Text>
            <Text style={[styles.headingValue, { color: COLORS.smooth }]}>3 pas : {lastHeadings[2].toFixed(1)}°</Text>
            <Text style={[styles.headingValue, { color: COLORS.adaptive }]}>Adaptatif : {lastHeadings[3].toFixed(1)}°</Text>
          </View>
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.section}>Indicateurs expérimentaux</Text>
        <Text style={styles.note}>La déviation mesure la dispersion des caps, et non l'erreur par rapport au vrai Nord ou à la direction réelle du piéton.</Text>
        <View style={styles.tableRow}>
          <Text style={[styles.tableCell, { flex: 1.3 }]}>Méthode</Text>
          <Text style={styles.tableCell}>Déviation</Text>
          <Text style={styles.tableCell}>Rectitude RMS*</Text>
        </View>
        {([
          ["Brut", "raw"],
          ["Par pas", "step"],
          ["3 pas", "smooth"],
          ["Adaptatif", "adaptive"],
        ] as [string, Model][]).map(([label, model]) => (
          <View key={model} style={styles.tableRow}>
            <Text style={[styles.tableCell, { flex: 1.3, color: COLORS[model] }]}>{label}</Text>
            <Text style={styles.tableCell}>{display(preview[model].headingDeviationDeg)}°</Text>
            <Text style={styles.tableCell}>{display(preview[model].lateralRmsM)} m</Text>
          </View>
        ))}
        <Text style={styles.note}>*Rectitude RMS : écart latéral par rapport à la droite départ–arrivée estimée. Pertinent uniquement pour « Ligne droite »; ne mesure pas l'erreur absolue ni la qualité des virages.</Text>
      </View>

      <Trajectories traces={traces} />

      <View style={styles.card}>
        <Text style={styles.section}>Enregistrement des essais</Text>
        <Pressable
          disabled={running || stepCount < 2 || saved}
          onPress={saveTrial}
          style={[styles.action, { backgroundColor: "#0f766e", opacity: running || stepCount < 2 || saved ? 0.45 : 1 }]}
        >
          <Text style={styles.buttonText}>{saved ? "Essai enregistré" : "Enregistrer l'essai"}</Text>
        </Pressable>
        <Text style={styles.note}>Essais sauvegardés (mémoire de session) : {trials.length}</Text>
        {trials.map((t) => (
          <View key={t.id} style={styles.trialCard}>
            <Text style={styles.trialTitle}>#{t.id} · {t.mode === "ligne" ? "Ligne droite" : "Avec virage"} · {t.steps.length} pas</Text>
            <Text style={styles.note}>Obs/pas : {t.meanObservationsPerStep.toFixed(2)} · Déviation brut / 3 pas : {display(t.raw.headingDeviationDeg)}° / {display(t.smooth.headingDeviationDeg)}°</Text>
            <Text style={styles.note}>Rectitude brut / 3 pas / adaptatif : {display(t.raw.lateralRmsM)} m / {display(t.smooth.lateralRmsM)} m / {display(t.adaptive.lateralRmsM)} m</Text>
            <Text style={styles.note}>Changements de cap détectés : {t.turnEvents} · Reprises après pause : {t.pauseTurnEvents}</Text>
          </View>
        ))}
        <View style={styles.row}>
          <Pressable style={[styles.button, { backgroundColor: "#334155" }]} onPress={() => exportCSV("summary")}>
            <Text style={styles.buttonText}>CSV essais</Text>
          </Pressable>
          <Pressable style={[styles.button, { backgroundColor: "#334155" }]} onPress={() => exportCSV("steps")}>
            <Text style={styles.buttonText}>CSV par pas</Text>
          </Pressable>
        </View>
        <Text style={styles.note}>Le partage iOS exporte du texte CSV. Copiez-le ou enregistrez-le avant de quitter la page; il n'y a pas de stockage permanent.</Text>
      </View>

      <Text style={styles.note}>
        Lissage adaptatif : seuil de 12°, transition de 2 pas et reprise après pause de 1,2 s (paramètres expérimentaux). La reprise utilise le cap iOS récent, sans modification rétroactive des anciens pas. Une rotation du téléphone seul peut encore être interprétée comme un virage ; ce problème reste celui de V2.2b.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f1f5f9" },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  title: { fontSize: 22, fontWeight: "700", color: "#0f172a" },
  status: { fontSize: 13, color: "#64748b" },
  card: { borderRadius: 14, padding: 16, backgroundColor: "#ffffff", gap: 10 },
  section: { fontSize: 17, fontWeight: "700", color: "#0f172a" },
  note: { fontSize: 12, lineHeight: 18, color: "#64748b" },
  measure: { fontSize: 15, color: "#334155" },
  row: { flexDirection: "row", gap: 10 },
  button: { flex: 1, borderRadius: 11, paddingVertical: 14, alignItems: "center" },
  buttonText: { color: "#ffffff", fontWeight: "700", fontSize: 15 },
  modeButton: { flex: 1, paddingVertical: 12, alignItems: "center", borderRadius: 10, backgroundColor: "#e2e8f0" },
  modeSelected: { backgroundColor: "#2563eb" },
  modeText: { color: "#334155", fontWeight: "600" },
  modeSelectedText: { color: "#ffffff" },
  headingValues: { gap: 5, paddingTop: 3 },
  headingValue: { fontSize: 15, fontWeight: "700" },
  tableRow: { flexDirection: "row", justifyContent: "space-between", gap: 4, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: "#f1f5f9" },
  tableCell: { flex: 1, textAlign: "left", color: "#334155", fontSize: 12 },
  plot: { position: "relative", alignSelf: "center", overflow: "hidden", borderWidth: 1, borderColor: "#e2e8f0", backgroundColor: "#f8fafc" },
  action: { borderRadius: 11, padding: 14, alignItems: "center" },
  trialCard: { backgroundColor: "#f1f5f9", borderRadius: 10, padding: 12, gap: 5 },
  trialTitle: { fontWeight: "700", color: "#0f172a" },
});
