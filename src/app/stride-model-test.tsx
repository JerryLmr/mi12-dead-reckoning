import * as Location from "expo-location";
import { Accelerometer } from "expo-sensors";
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
 * MI12 — V2.1 : comparaison de trois estimateurs de longueur du pas.
 * 1. Fixe : L = 0.70 m
 * 2. Cadence : L = 0.70 + 0.18 (f - 1.8) (modèle provisoire)
 * 3. Weinberg : L = K (amax - amin)^(1/4) (modèle expérimental)
 *
 * Le pas est détecté avec l'algorithme V0 inchangé.
 * L'accélération utilisée est la norme du vecteur (en g), centrée
 * puis lissée; elle n'est PAS l'accélération verticale pure du corps.
 */

const REFERENCE_DISTANCE_M = 22;
const FIXED_LENGTH_M = 0.7;
const REFERENCE_CADENCE = 1.8;
const CADENCE_SLOPE = 0.18;
const CADENCE_ALPHA = 0.25;
const DEFAULT_WEINBERG_K = 0.74; // Hypothèse de départ, PAS une constante universelle.

const INTERVAL_MS = 20;
const PEAK_THRESHOLD = 0.12;
const REARM_THRESHOLD = 0.02;
const MIN_STEP_INTERVAL_MS = 330;
const MOVING_AVERAGE_SIZE = 5;
const MAX_CADENCE_INTERVAL_MS = 1200;

type Position = { x: number; y: number };
const ORIGIN: Position = { x: 0, y: 0 };
type Mode = "lente" | "normale" | "rapide";
type Model = "fixe" | "cadence" | "weinberg";
type StepRecord = {
  index: number;
  timeMs: number;
  cadence: number | null;
  accelerationMinG: number | null;
  accelerationMaxG: number | null;
  accelerationRangeG: number | null;
  weinbergFeature: number | null;
  lengthFixed: number;
  lengthCadence: number;
  lengthWeinberg: number;
};
type Trial = {
  id: number;
  mode: Mode;
  distance: number;
  n: number;
  durationS: number;
  averageCadence: number | null;
  fixedDistance: number;
  cadenceDistance: number;
  weinbergDistance: number;
  kUsed: number;
  kSuggested: number | null;
  validFeatures: number;
  steps: StepRecord[];
};

const MODE_LABELS: Record<Mode, string> = {
  lente: "Lente",
  normale: "Normale",
  rapide: "Rapide",
};

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

function cadenceStepLength(f: number) {
  return clamp(
    FIXED_LENGTH_M + CADENCE_SLOPE * (f - REFERENCE_CADENCE),
    0.45,
    0.95,
  );
}

function num(v: number | null, decimals = 3) {
  return v === null || !Number.isFinite(v) ? "--" : v.toFixed(decimals);
}

function csvNum(v: number | null, decimals = 5) {
  return v === null || !Number.isFinite(v) ? "" : v.toFixed(decimals);
}

function nextPosition(
  previous: Position,
  length: number,
  cap: number,
): Position {
  const theta = (cap * Math.PI) / 180;
  return {
    x: previous.x + length * Math.sin(theta),
    y: previous.y + length * Math.cos(theta),
  };
}

function Trace({
  fixed,
  cadence,
  weinberg,
}: {
  fixed: Position[];
  cadence: Position[];
  weinberg: Position[];
}) {
  const { width } = useWindowDimensions();
  const size = Math.min(width - 60, 340);
  const center = size / 2;
  const extent = Math.max(
    5,
    ...[...fixed, ...cadence, ...weinberg].map((p) =>
      Math.max(Math.abs(p.x), Math.abs(p.y)),
    ),
  );
  const scale = (size - 32) / (2.4 * extent);
  function xy(p: Position) {
    return { x: center + p.x * scale, y: center - p.y * scale };
  }
  function line(points: Position[], color: string) {
    return points.slice(1).map((p, i) => {
      const a = xy(points[i]);
      const b = xy(p);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy);
      return (
        <View
          key={color + i}
          style={{
            position: "absolute",
            left: (a.x + b.x - length) / 2,
            top: (a.y + b.y) / 2 - 1.5,
            width: length,
            height: 3,
            backgroundColor: color,
            borderRadius: 2,
            transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }],
          }}
        />
      );
    });
  }
  return (
    <View style={styles.card}>
      <Text style={styles.section}>Trajectoires comparées (Est–Nord)</Text>
      <View
        style={{
          width: size,
          height: size,
          alignSelf: "center",
          backgroundColor: "#f8fafc",
          borderWidth: 1,
          borderColor: "#e2e8f0",
          overflow: "hidden",
        }}
      >
        <View
          style={{
            position: "absolute",
            left: center,
            width: 1,
            height: size,
            backgroundColor: "#cbd5e1",
          }}
        />
        <View
          style={{
            position: "absolute",
            top: center,
            width: size,
            height: 1,
            backgroundColor: "#cbd5e1",
          }}
        />
        {line(fixed, "#2563eb")}
        {line(cadence, "#ea580c")}
        {line(weinberg, "#9333ea")}
        <View
          style={{
            position: "absolute",
            left: center - 5,
            top: center - 5,
            width: 10,
            height: 10,
            borderRadius: 5,
            backgroundColor: "#16a34a",
          }}
        />
      </View>
      <Text style={styles.sub}>
        🔵 Fixe · 🟠 Cadence · 🟣 Weinberg · 🟢 Départ
      </Text>
      <Text style={styles.sub}>Échelle : ±{(1.2 * extent).toFixed(1)} m</Text>
    </View>
  );
}

export default function StrideModelTest() {
  const [status, setStatus] = useState("Initialisation...");
  const [mode, setMode] = useState<Mode>("normale");
  const [running, setRunning] = useState(false);
  const [steps, setSteps] = useState(0);
  const [heading, setHeading] = useState<number | null>(null);
  const [instantCadence, setInstantCadence] = useState<number | null>(null);
  const [averageCadence, setAverageCadence] = useState<number | null>(null);
  const [lastRange, setLastRange] = useState<number | null>(null);
  const [lastWeinbergLength, setLastWeinbergLength] = useState<number | null>(
    null,
  );
  const [validFeatures, setValidFeatures] = useState(0);
  const [durationS, setDurationS] = useState(0);
  const [distanceFixed, setDistanceFixed] = useState(0);
  const [distanceCadence, setDistanceCadence] = useState(0);
  const [distanceWeinberg, setDistanceWeinberg] = useState(0);
  const [trials, setTrials] = useState<Trial[]>([]);
  const [fixedTrace, setFixedTrace] = useState<Position[]>([ORIGIN]);
  const [cadenceTrace, setCadenceTrace] = useState<Position[]>([ORIGIN]);
  const [weinbergTrace, setWeinbergTrace] = useState<Position[]>([ORIGIN]);
  const [saved, setSaved] = useState(false);
  const [kUsed, setKUsed] = useState(DEFAULT_WEINBERG_K);

  const runningRef = useRef(false);
  const headingRef = useRef<number | null>(null);
  const samplesRef = useRef<number[]>([]);
  const armedRef = useRef(true);
  const lastStepRef = useRef<number | null>(null);
  const firstStepRef = useRef<number | null>(null);
  const startRef = useRef<number | null>(null);
  const endRef = useRef<number | null>(null);
  const cadenceRef = useRef<number | null>(null);
  const stepRecordsRef = useRef<StepRecord[]>([]);
  const distanceCadenceRef = useRef(0);
  const distanceWeinbergRef = useRef(0);
  const kRef = useRef(DEFAULT_WEINBERG_K);
  const positionsRef = useRef<Record<Model, Position>>({
    fixe: ORIGIN,
    cadence: ORIGIN,
    weinberg: ORIGIN,
  });
  const tracesRef = useRef<Record<Model, Position[]>>({
    fixe: [ORIGIN],
    cadence: [ORIGIN],
    weinberg: [ORIGIN],
  });

  // Un cycle de marche = depuis un pas détecté jusqu'au pas suivant.
  // Le premier pas n'a pas de cycle complet : on utilise 0,70 m pour lui.
  const cycleMinRef = useRef(Infinity);
  const cycleMaxRef = useRef(-Infinity);

  function averageCadenceFromSteps(records: StepRecord[]) {
    if (records.length < 2) return null;
    const ms = records[records.length - 1].timeMs - records[0].timeMs;
    return ms > 0 ? (records.length - 1) / (ms / 1000) : null;
  }

  function clearCurrent() {
    runningRef.current = false;
    setRunning(false);
    samplesRef.current = [];
    armedRef.current = true;
    lastStepRef.current = null;
    firstStepRef.current = null;
    startRef.current = null;
    endRef.current = null;
    cadenceRef.current = null;
    stepRecordsRef.current = [];
    distanceCadenceRef.current = 0;
    distanceWeinbergRef.current = 0;
    cycleMinRef.current = Infinity;
    cycleMaxRef.current = -Infinity;
    positionsRef.current = { fixe: ORIGIN, cadence: ORIGIN, weinberg: ORIGIN };
    tracesRef.current = {
      fixe: [ORIGIN],
      cadence: [ORIGIN],
      weinberg: [ORIGIN],
    };
    setFixedTrace([ORIGIN]);
    setCadenceTrace([ORIGIN]);
    setWeinbergTrace([ORIGIN]);
    setSteps(0);
    setInstantCadence(null);
    setAverageCadence(null);
    setLastRange(null);
    setLastWeinbergLength(null);
    setValidFeatures(0);
    setDurationS(0);
    setDistanceFixed(0);
    setDistanceCadence(0);
    setDistanceWeinberg(0);
    setSaved(false);
    setStatus("Prêt pour un nouvel essai");
  }

  function start() {
    if (headingRef.current === null) {
      setStatus("En attente du cap iOS...");
      return;
    }
    clearCurrent();
    startRef.current = Date.now();
    runningRef.current = true;
    setRunning(true);
    setStatus("Enregistrement en cours...");
  }

  function stop() {
    if (!runningRef.current) return;
    endRef.current = Date.now();
    runningRef.current = false;
    setRunning(false);
    const startMs = startRef.current;
    setDurationS(startMs === null ? 0 : (endRef.current - startMs) / 1000);
    setAverageCadence(averageCadenceFromSteps(stepRecordsRef.current));
    setStatus("Essai terminé — enregistrer les résultats");
  }

  // K est calculé à partir de la distance réelle et des features observées.
  // Comme le premier pas ne possède pas de cycle complet :
  //   D = 0.70 + K * somme(q_i), i = 2..N
  // Cette valeur est un CALIBRAGE sur l'essai, pas une validation indépendante.
  function proposedK(records: StepRecord[]) {
    const sumQ = records.reduce((sum, r) => sum + (r.weinbergFeature ?? 0), 0);
    if (sumQ <= 0 || records.length < 3) return null;
    return (REFERENCE_DISTANCE_M - FIXED_LENGTH_M) / sumQ;
  }

  function saveTrial() {
    if (runningRef.current) {
      Alert.alert("Essai en cours", "Appuyez d'abord sur Stop.");
      return;
    }
    if (saved) {
      Alert.alert("Déjà enregistré", "Cet essai a déjà été enregistré.");
      return;
    }
    const records = stepRecordsRef.current;
    if (records.length < 3) {
      Alert.alert("Données insuffisantes", "Effectuez au moins 3 pas.");
      return;
    }
    const startMs = startRef.current;
    const endMs = endRef.current;
    const trial: Trial = {
      id: trials.length + 1,
      mode,
      distance: REFERENCE_DISTANCE_M,
      n: records.length,
      durationS:
        startMs === null || endMs === null ? 0 : (endMs - startMs) / 1000,
      averageCadence: averageCadenceFromSteps(records),
      fixedDistance: records.length * FIXED_LENGTH_M,
      cadenceDistance: distanceCadenceRef.current,
      weinbergDistance: distanceWeinbergRef.current,
      kUsed: kRef.current,
      kSuggested: proposedK(records),
      validFeatures: records.filter((r) => r.weinbergFeature !== null).length,
      steps: records.map((r) => ({ ...r })),
    };
    setTrials((prev) => [...prev, trial]);
    setSaved(true);
    setStatus(`Essai ${trial.id} enregistré`);
  }

  // On n'applique PAS automatiquement le K trouvé aux essais utilisés
  // pour le calculer, afin de ne pas confondre calibration et validation.
  function applyPooledK() {
    let totalFeature = 0;
    let totalTarget = 0;
    for (const trial of trials) {
      const feature = trial.steps.reduce(
        (sum, record) => sum + (record.weinbergFeature ?? 0),
        0,
      );
      if (feature > 0) {
        totalFeature += feature;
        totalTarget += REFERENCE_DISTANCE_M - FIXED_LENGTH_M;
      }
    }
    if (totalFeature <= 0) {
      Alert.alert(
        "Pas de calibration",
        "Enregistrez d'abord des essais valides.",
      );
      return;
    }
    const next = totalTarget / totalFeature;
    kRef.current = next;
    setKUsed(next);
    setStatus(`K calibré = ${next.toFixed(4)} — actif aux PROCHAINS essais`);
  }

  async function exportSummary() {
    if (!trials.length) {
      Alert.alert("Aucun essai", "Enregistrez d'abord un essai.");
      return;
    }
    const header = [
      "Essai",
      "Mode",
      "Distance_reference_m",
      "Pas_detectes",
      "Duree_s",
      "Cadence_moyenne_pas_s",
      "Longueur_moyenne_reference_m",
      "Distance_fixe_m",
      "Distance_cadence_m",
      "Distance_Weinberg_m",
      "Erreur_fixe_m",
      "Erreur_cadence_m",
      "Erreur_Weinberg_m",
      "K_utilise",
      "K_suggere_calibration",
      "Cycles_acc_valides",
    ].join(",");
    const rows = trials.map((t) =>
      [
        t.id,
        t.mode,
        t.distance,
        t.n,
        t.durationS.toFixed(3),
        csvNum(t.averageCadence),
        csvNum(t.distance / t.n),
        csvNum(t.fixedDistance),
        csvNum(t.cadenceDistance),
        csvNum(t.weinbergDistance),
        csvNum(Math.abs(t.fixedDistance - t.distance)),
        csvNum(Math.abs(t.cadenceDistance - t.distance)),
        csvNum(Math.abs(t.weinbergDistance - t.distance)),
        csvNum(t.kUsed),
        csvNum(t.kSuggested),
        t.validFeatures,
      ].join(","),
    );
    await Share.share({
      title: "MI12 V2.1 — essais",
      message: [header, ...rows].join("\n"),
    });
  }

  async function exportSteps() {
    if (!trials.length) {
      Alert.alert("Aucun essai", "Enregistrez d'abord un essai.");
      return;
    }
    const header = [
      "Essai",
      "Mode",
      "Pas",
      "Temps_relatif_ms",
      "Cadence_filtree_pas_s",
      "Acc_min_g",
      "Acc_max_g",
      "Delta_acc_g",
      "Weinberg_feature",
      "L_fixe_m",
      "L_cadence_m",
      "L_Weinberg_m",
      "K_utilise",
    ].join(",");
    const rows: string[] = [];
    trials.forEach((trial) => {
      const first = trial.steps[0]?.timeMs ?? 0;
      trial.steps.forEach((s) =>
        rows.push(
          [
            trial.id,
            trial.mode,
            s.index,
            s.timeMs - first,
            csvNum(s.cadence),
            csvNum(s.accelerationMinG),
            csvNum(s.accelerationMaxG),
            csvNum(s.accelerationRangeG),
            csvNum(s.weinbergFeature),
            csvNum(s.lengthFixed),
            csvNum(s.lengthCadence),
            csvNum(s.lengthWeinberg),
            csvNum(trial.kUsed),
          ].join(","),
        ),
      );
    });
    await Share.share({
      title: "MI12 V2.1 — donnees par pas",
      message: [header, ...rows].join("\n"),
    });
  }

  useEffect(() => {
    let mounted = true;
    let accSubscription:
      | ReturnType<typeof Accelerometer.addListener>
      | undefined;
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
          setStatus("Permission du cap iOS refusée");
          return;
        }
        const headingSub = await Location.watchHeadingAsync((h) => {
          if (!mounted) return;
          if (!Number.isFinite(h.magHeading) || h.magHeading < 0) return;
          const value = ((h.magHeading % 360) + 360) % 360;
          headingRef.current = value;
          setHeading(value);
        });
        if (!mounted) {
          headingSub.remove();
          return;
        }
        headingSubscription = headingSub;
        Accelerometer.setUpdateInterval(INTERVAL_MS);
        accSubscription = Accelerometer.addListener(({ x, y, z }) => {
          if (!mounted || !runningRef.current) return;

          // Même signal de détection qu'en V0 : ||a|| - 1 g, moyenne mobile.
          const samples = samplesRef.current;
          samples.push(Math.hypot(x, y, z) - 1);
          if (samples.length > MOVING_AVERAGE_SIZE) samples.shift();
          const filtered = samples.reduce((a, b) => a + b, 0) / samples.length;
          cycleMinRef.current = Math.min(cycleMinRef.current, filtered);
          cycleMaxRef.current = Math.max(cycleMaxRef.current, filtered);

          if (filtered <= REARM_THRESHOLD) armedRef.current = true;
          const now = Date.now();
          const last = lastStepRef.current;
          if (
            !(
              armedRef.current &&
              filtered >= PEAK_THRESHOLD &&
              (last === null || now - last >= MIN_STEP_INTERVAL_MS)
            )
          )
            return;

          armedRef.current = false;
          if (firstStepRef.current === null) firstStepRef.current = now;
          const n = stepRecordsRef.current.length + 1;

          let cadence: number | null = null;
          let currentF = cadenceRef.current ?? REFERENCE_CADENCE;
          if (last !== null) {
            const intervalMs = now - last;

            if (intervalMs > 0 && intervalMs < MAX_CADENCE_INTERVAL_MS) {
              const observed = clamp(1000 / intervalMs, 0.6, 3.0);

              currentF =
                cadenceRef.current === null
                  ? observed
                  : (1 - CADENCE_ALPHA) * cadenceRef.current +
                    CADENCE_ALPHA * observed;

              cadenceRef.current = currentF;
            }

            // Si une pause est détectée, on conserve
            // la dernière cadence connue.
            cadence = cadenceRef.current;
            setInstantCadence(cadence);
          }

          // Le premier événement ne termine pas un cycle complet.
          // Les données du 2e pas et suivants couvrent un cycle entre
          // deux détections successives (approximation du cycle de marche).
          let accMin: number | null = null;
          let accMax: number | null = null;
          let delta: number | null = null;
          let feature: number | null = null;
          if (
            last !== null &&
            Number.isFinite(cycleMinRef.current) &&
            Number.isFinite(cycleMaxRef.current)
          ) {
            accMin = cycleMinRef.current;
            accMax = cycleMaxRef.current;
            delta = Math.max(0, accMax - accMin);
            if (delta > 0) feature = Math.pow(delta, 0.25);
          }

          const lengthCadence = cadenceStepLength(currentF);
          const lengthWeinberg =
            feature === null
              ? FIXED_LENGTH_M // Pas initial / feature manquante.
              : kRef.current * feature;

          const record: StepRecord = {
            index: n,
            timeMs: now,
            cadence,
            accelerationMinG: accMin,
            accelerationMaxG: accMax,
            accelerationRangeG: delta,
            weinbergFeature: feature,
            lengthFixed: FIXED_LENGTH_M,
            lengthCadence,
            lengthWeinberg,
          };
          stepRecordsRef.current.push(record);
          lastStepRef.current = now;

          // Démarrer une nouvelle fenêtre de cycle.
          cycleMinRef.current = filtered;
          cycleMaxRef.current = filtered;

          distanceCadenceRef.current += lengthCadence;
          distanceWeinbergRef.current += lengthWeinberg;
          setSteps(n);
          setDistanceFixed(n * FIXED_LENGTH_M);
          setDistanceCadence(distanceCadenceRef.current);
          setDistanceWeinberg(distanceWeinbergRef.current);
          setAverageCadence(averageCadenceFromSteps(stepRecordsRef.current));
          setLastRange(delta);
          setLastWeinbergLength(lengthWeinberg);
          setValidFeatures(
            stepRecordsRef.current.filter((s) => s.weinbergFeature !== null)
              .length,
          );

          // La visualisation utilise le même cap iOS pour les 3 modèles.
          const currentHeading = headingRef.current;
          if (currentHeading !== null) {
            const lengths: Record<Model, number> = {
              fixe: FIXED_LENGTH_M,
              cadence: lengthCadence,
              weinberg: lengthWeinberg,
            };
            for (const model of ["fixe", "cadence", "weinberg"] as Model[]) {
              const next = nextPosition(
                positionsRef.current[model],
                lengths[model],
                currentHeading,
              );
              positionsRef.current[model] = next;
              tracesRef.current[model].push(next);
            }
            setFixedTrace([...tracesRef.current.fixe]);
            setCadenceTrace([...tracesRef.current.cadence]);
            setWeinbergTrace([...tracesRef.current.weinberg]);
          }
        });
        if (mounted) setStatus("Prêt — choisissez une vitesse puis Start");
      } catch (error) {
        if (mounted) setStatus(`Erreur : ${String(error)}`);
      }
    }

    initialize();
    return () => {
      mounted = false;
      runningRef.current = false;
      accSubscription?.remove();
      headingSubscription?.remove();
    };
  }, []);

  const proposed = proposedK(stepRecordsRef.current);
  const distanceErr = (d: number) =>
    Math.abs(REFERENCE_DISTANCE_M - d).toFixed(2);

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text style={styles.title}>V2.1 — Pas : cadence + accélération</Text>
      <Text style={styles.sub}>{status}</Text>
      <View style={styles.card}>
        <Text style={styles.section}>Référence : {REFERENCE_DISTANCE_M} m</Text>
        <Text style={styles.sub}>
          11 dalles × 2 m · mêmes points de départ et d'arrivée
        </Text>
        <View style={styles.row}>
          {(["lente", "normale", "rapide"] as Mode[]).map((value) => (
            <Pressable
              key={value}
              disabled={running}
              onPress={() => setMode(value)}
              style={[styles.choice, mode === value && styles.selected]}
            >
              <Text
                style={[
                  styles.choiceText,
                  mode === value && styles.selectedText,
                ]}
              >
                {MODE_LABELS[value]}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={styles.row}>
        <Pressable
          onPress={running ? stop : start}
          style={[
            styles.button,
            { backgroundColor: running ? "#dc2626" : "#16a34a" },
          ]}
        >
          <Text style={styles.buttonText}>{running ? "Stop" : "Start"}</Text>
        </Pressable>
        <Pressable
          onPress={clearCurrent}
          style={[styles.button, { backgroundColor: "#64748b" }]}
        >
          <Text style={styles.buttonText}>Reset</Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.section}>Mesures de l'essai</Text>
        <Text style={styles.data}>Pas détectés : {steps}</Text>
        <Text style={styles.data}>
          Durée Start–Stop : {durationS.toFixed(2)} s
        </Text>
        <Text style={styles.data}>
          Cadence moyenne : {num(averageCadence)} pas/s
        </Text>
        <Text style={styles.data}>
          Cadence filtrée : {num(instantCadence)} pas/s
        </Text>
        <Text style={styles.data}>Cap iOS : {num(heading, 1)}°</Text>
        <Text style={styles.data}>
          Δacc dernier cycle : {num(lastRange, 4)} g
        </Text>
        <Text style={styles.data}>
          Cycles acc valides : {validFeatures}/{Math.max(0, steps - 1)}
        </Text>
        <Text style={styles.data}>
          L Weinberg dernier pas : {num(lastWeinbergLength)} m
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.section}>Même marche, trois modèles</Text>
        <View style={styles.modelRow}>
          <Text style={styles.model}>V1 fixe</Text>
          <Text style={styles.value}>{distanceFixed.toFixed(2)} m</Text>
          <Text style={styles.error}>
            Écart : {steps ? distanceErr(distanceFixed) : "--"} m
          </Text>
        </View>
        <View style={styles.modelRow}>
          <Text style={styles.model}>Cadence (provisoire)</Text>
          <Text style={styles.value}>{distanceCadence.toFixed(2)} m</Text>
          <Text style={styles.error}>
            Écart : {steps ? distanceErr(distanceCadence) : "--"} m
          </Text>
        </View>
        <View style={styles.modelRow}>
          <Text style={styles.model}>Weinberg (accélération)</Text>
          <Text style={styles.value}>{distanceWeinberg.toFixed(2)} m</Text>
          <Text style={styles.error}>
            Écart : {steps ? distanceErr(distanceWeinberg) : "--"} m
          </Text>
        </View>
        <Text style={styles.sub}>
          Les erreurs ne sont significatives qu'après avoir marché exactement 22
          m.
        </Text>
      </View>

      <Trace
        fixed={fixedTrace}
        cadence={cadenceTrace}
        weinberg={weinbergTrace}
      />

      <View style={styles.card}>
        <Text style={styles.section}>Coefficient Weinberg K</Text>
        <Text style={styles.data}>K utilisé : {kUsed.toFixed(4)}</Text>
        <Text style={styles.data}>
          K suggéré pour cet essai : {num(proposed, 4)}
        </Text>
        <Text style={styles.sub}>
          Le premier pas utilise 0,70 m faute de cycle complet. Le K suggéré
          compense cette première étape. Il est obtenu à partir des 22 m : c'est
          une calibration, pas une preuve de précision.
        </Text>
        {/* <Pressable
          style={[styles.button, { backgroundColor: "#7c3aed" }]}
          onPress={applyPooledK}
        >
          <Text style={styles.buttonText}>
            Activer K calibré (essais suivants)
          </Text>
        </Pressable> */}
        <Text style={styles.sub}>
          Le modèle ne se réajuste jamais automatiquement pendant l'essai.
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.section}>Enregistrement des essais</Text>
        <Pressable
          onPress={saveTrial}
          disabled={running || saved || steps < 3}
          style={[
            styles.button,
            {
              backgroundColor: "#0f766e",
              opacity: running || saved || steps < 3 ? 0.4 : 1,
            },
          ]}
        >
          <Text style={styles.buttonText}>
            {saved ? "Essai enregistré" : "Enregistrer l'essai"}
          </Text>
        </Pressable>
        <Text style={styles.sub}>
          Essais sauvegardés en mémoire : {trials.length}
        </Text>
        {trials.map((t) => (
          <View key={t.id} style={styles.savedTrial}>
            <Text style={styles.data}>
              #{t.id} {MODE_LABELS[t.mode]} — {t.n} pas —{" "}
              {num(t.averageCadence)} pas/s
            </Text>
            <Text style={styles.sub}>
              Fixe {t.fixedDistance.toFixed(2)} m · Cadence{" "}
              {t.cadenceDistance.toFixed(2)} m · Weinberg{" "}
              {t.weinbergDistance.toFixed(2)} m
            </Text>
            <Text style={styles.sub}>
              K = {t.kUsed.toFixed(4)} · K calibré (cet essai) ={" "}
              {num(t.kSuggested, 4)}
            </Text>
          </View>
        ))}
        <View style={styles.row}>
          <Pressable
            onPress={exportSummary}
            style={[styles.button, { backgroundColor: "#334155" }]}
          >
            <Text style={styles.buttonText}>CSV essais</Text>
          </Pressable>
          <Pressable
            onPress={exportSteps}
            style={[styles.button, { backgroundColor: "#334155" }]}
          >
            <Text style={styles.buttonText}>CSV par pas</Text>
          </Pressable>
        </View>
        <Text style={styles.sub}>
          Export via la feuille de partage iOS. Copiez ou enregistrez le texte
          CSV. Les données restent en mémoire uniquement pendant cette session.
        </Text>
      </View>

      <Text style={styles.sub}>
        IMPORTANT : cette variante de Weinberg utilise la norme de
        l'accélération filtrée, et non l'accélération verticale anatomique. Le
        résultat est expérimental et sensible à la manière de tenir le
        téléphone.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, paddingBottom: 48, gap: 12, backgroundColor: "#f1f5f9" },
  title: { fontSize: 21, fontWeight: "700", color: "#0f172a" },
  sub: { fontSize: 12, color: "#64748b", lineHeight: 18 },
  card: { padding: 15, borderRadius: 13, backgroundColor: "white", gap: 9 },
  section: { fontSize: 16, fontWeight: "700", color: "#0f172a" },
  data: { fontSize: 14, color: "#334155" },
  row: { flexDirection: "row", gap: 8 },
  choice: {
    flex: 1,
    paddingVertical: 11,
    alignItems: "center",
    borderRadius: 9,
    backgroundColor: "#e2e8f0",
  },
  selected: { backgroundColor: "#2563eb" },
  choiceText: { fontSize: 13, fontWeight: "600", color: "#334155" },
  selectedText: { color: "white" },
  button: { flex: 1, padding: 13, alignItems: "center", borderRadius: 10 },
  buttonText: {
    color: "white",
    fontSize: 14,
    fontWeight: "700",
    textAlign: "center",
  },
  modelRow: {
    borderTopWidth: 1,
    borderColor: "#e2e8f0",
    paddingTop: 9,
    gap: 3,
  },
  model: { fontSize: 14, fontWeight: "600", color: "#475569" },
  value: { fontSize: 23, fontWeight: "700", color: "#2563eb" },
  error: { fontSize: 12, fontWeight: "600", color: "#b45309" },
  savedTrial: {
    backgroundColor: "#f8fafc",
    padding: 10,
    gap: 4,
    borderRadius: 8,
  },
});
