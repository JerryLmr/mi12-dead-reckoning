import { Accelerometer } from "expo-sensors";
import * as Location from "expo-location";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, Share, StyleSheet, Text, View } from "react-native";
import WebView from "react-native-webview";

/**
 * MI12 — V2.3: comparaison simultanée sur la carte PG1.
 * Baseline V1.2 = 0.70 m/pas + magHeading instantané.
 * Quatre variantes calculées en parallèle (étude d’ablation).
 * Le détecteur de pas reste strictement le même pour les deux trajectoires.
 * Le premier pas utilise la cadence de référence 1.8 pas/s (L = 0.70 m).
 * Origine choisie sur la carte avant le départ (ou valeur PG1 par défaut).
 * Le changement d'origine ne modifie pas les positions locales ni la fermeture.
 */
const START_LAT = 49.40020289;
const START_LNG = 2.80016792;
// Si votre ancienne page contient déjà la clé Google Maps, reprenez exactement
// sa configuration ici; ne publiez pas de clé non restreinte dans GitHub.
const MAPS_API_KEY = process.env.EXPO_PUBLIC_GOOGLE_MAPS_KEY ?? "";

// Détection de pas V0
const ACC_INTERVAL_MS = 20;
const PEAK_THRESHOLD = 0.12;
const REARM_THRESHOLD = 0.02;
const MIN_STEP_INTERVAL_MS = 330;
const MOVING_AVERAGE_SIZE = 5;

// Longueur V2.1 (paramètres exploratoires, non un modèle universel)
const FIXED_LENGTH = 0.70;
const CADENCE_REFERENCE = 1.8;
const CADENCE_SLOPE = 0.18;
const CADENCE_ALPHA = 0.25;

// Cap V2.2a
const TURN_THRESHOLD_DEG = 12;
const TURN_HOLD_STEPS = 2;
const PAUSE_INTERVAL_MS = 1200;
const THREE_STEP_WINDOW = 3;
const MAX_CADENCE_INTERVAL_MS = 1200;

type XY = { x: number; y: number };
type GeoPoint = { lat: number; lng: number };
type HeadingMode = "lissage" | "virage" | "reprise";
type Variant = "cadenceRaw" | "fixedAdaptive" | "cadenceAdaptive";
const VARIANT_LABEL: Record<Variant,string> = {
  cadenceRaw: "B · Cadence + cap brut",
  fixedAdaptive: "C · Pas fixe + cap adaptatif",
  cadenceAdaptive: "D · Cadence + cap adaptatif",
};
type Step = {
  n: number; timeMs: number; intervalMs: number | null;
  headingSamples: number; rawHeading: number; stepHeading: number;
  smoothHeading: number; adaptiveHeading: number; headingMode: HeadingMode;
  turnDetected: boolean; pauseTurnDetected: boolean;
  cadenceHz: number; fixedLength: number; adaptiveLength: number;
  baseline: XY; cadenceRaw: XY; fixedAdaptive: XY; improved: XY;
};
const ZERO: XY = { x: 0, y: 0 };
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const norm360 = (d: number) => ((d % 360) + 360) % 360;
const deltaHeading = (a: number, b: number) => ((a - b + 540) % 360) - 180;
function circularMean(values: number[]): number | null {
  if (!values.length) return null;
  let c = 0; let s = 0;
  for (const degrees of values) {
    c += Math.cos(degrees * Math.PI / 180);
    s += Math.sin(degrees * Math.PI / 180);
  }
  if (Math.hypot(c, s) < 1e-7) return null;
  return norm360(Math.atan2(s, c) * 180 / Math.PI);
}
function advance(p: XY, length: number, heading: number): XY {
  const a = heading * Math.PI / 180;
  return { x: p.x + length * Math.sin(a), y: p.y + length * Math.cos(a) };
}
const fmt = (v: number, n = 2) => v.toFixed(n);
function distance(p: XY): number { return Math.hypot(p.x, p.y); }

function makeMapHtml(apiKey: string): string {
  const key = encodeURIComponent(apiKey);

  return `
<!DOCTYPE html>
<html>
<head>
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1,
    maximum-scale=1, user-scalable=no"
  />

  <style>
    html, body {
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
    }

    #map-shell {
      position: relative;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }

    #map {
      width: 100%;
      height: 100%;
    }

    /*
     * Le Canvas se trouve AU-DESSUS de Google Maps.
     * pointer-events: none permet de déplacer
     * et zoomer normalement la carte.
     */
    #trajectory-layer {
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      z-index: 100;
      pointer-events: none;
    }

    #debug {
      position: absolute;
      top: 12px;
      right: 12px;
      z-index: 110;
      background: rgba(255,255,255,0.95);
      padding: 7px 10px;
      border-radius: 8px;
      color: #334155;
      font: 12px sans-serif;
      pointer-events: none;
    }
  </style>
</head>

<body>
  <div id="map-shell">
    <div id="map"></div>

    <canvas id="trajectory-layer"></canvas>

    <div id="debug">
      Initialisation...
    </div>
  </div>

  <script>
    // --------------------------------------------------
    // Configuration
    // --------------------------------------------------

    let origin = {
      lat: ${START_LAT},
      lng: ${START_LNG}
    };
    let selectionMode = false;
    let candidateOrigin = null;

    let map = null;
    let projectionOverlay = null;
    let projectionReady = false;
    let readySent = false;

    // Toutes les positions locales (x, y).
    // La première position est toujours l'origine.
    let positions = [{ x: 0, y: 0 }];
    let positionsAmeliore = [{ x: 0, y: 0 }];
    let selectedVariant = "cadenceRaw";

    const canvas =
      document.getElementById("trajectory-layer");

    const context =
      canvas.getContext("2d");

    let drawRequested = false;

    // --------------------------------------------------
    // Communication avec React Native
    // --------------------------------------------------

    function notify(type, message) {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(
          JSON.stringify({
            type: type,
            message: message || ""
          })
        );
      }
    }

    function updateDebug(text) {
      document.getElementById("debug").textContent =
        text;
    }

    // --------------------------------------------------
    // Conversion des coordonnées
    //
    // X : Est, en mètres
    // Y : Nord, en mètres
    // --------------------------------------------------

    function positionToLatLng(position) {
      return {
        lat:
          origin.lat +
          position.y / 111320,

        lng:
          origin.lng +
          position.x /
          (
            111320 *
            Math.cos(origin.lat * Math.PI / 180)
          )
      };
    }

    // --------------------------------------------------
    // Projection Google Maps
    //
    // Convertir une position locale en pixels
    // dans le conteneur de la carte.
    // --------------------------------------------------

    function positionToPixel(position) {
      if (!projectionOverlay || !projectionReady) {
        return null;
      }

      const projection =
        projectionOverlay.getProjection();

      if (!projection) return null;

      const coordinate =
        positionToLatLng(position);

      return projection.fromLatLngToContainerPixel(
        new google.maps.LatLng(
          coordinate.lat,
          coordinate.lng
        )
      );
    }

    // --------------------------------------------------
    // Adapter la résolution du Canvas
    // à celle de l'écran.
    // --------------------------------------------------

    function resizeCanvas() {
      const rect =
        document.getElementById("map-shell")
          .getBoundingClientRect();

      const ratio =
        window.devicePixelRatio || 1;

      const targetWidth =
        Math.round(rect.width * ratio);

      const targetHeight =
        Math.round(rect.height * ratio);

      if (
        canvas.width !== targetWidth ||
        canvas.height !== targetHeight
      ) {
        canvas.width = targetWidth;
        canvas.height = targetHeight;
      }

      context.setTransform(
        ratio, 0, 0, ratio, 0, 0
      );

      return {
        width: rect.width,
        height: rect.height
      };
    }

    // --------------------------------------------------
    // Dessiner un cercle en coordonnées écran.
    // --------------------------------------------------

    function drawDot(
      point,
      radius,
      fillColor,
      strokeColor
    ) {
      if (!point) return;

      context.beginPath();

      context.arc(
        point.x,
        point.y,
        radius,
        0,
        Math.PI * 2
      );

      context.fillStyle = fillColor;
      context.fill();

      context.lineWidth = 2;
      context.strokeStyle = strokeColor;
      context.stroke();
    }

    // --------------------------------------------------
    // Dessin complet de la trajectoire
    // --------------------------------------------------

    function drawTrajectory() {
      drawRequested = false;

      const size = resizeCanvas();

      context.clearRect(
        0,
        0,
        size.width,
        size.height
      );

      if (!projectionReady) {
        updateDebug("Projection en attente...");
        return;
      }

      const pixels = positions.map(positionToPixel);
      const pixelsAmeliore = positionsAmeliore.map(positionToPixel);

      const validPixels = pixels.filter(
        function(p) {
          return p !== null;
        }
      );

      if (validPixels.length === 0) {
        updateDebug("Aucun point projeté");
        return;
      }

      // ----------------------------------------------
      // Tracé blanc : contour pour améliorer
      // la lisibilité sur la carte.
      // ----------------------------------------------

      function drawPath(pathPixels, color, lineWidth) {
        context.beginPath();

        let started = false;

        pathPixels.forEach(function(point) {
          if (!point) {
            started = false;
            return;
          }

          if (!started) {
            context.moveTo(
              point.x,
              point.y
            );

            started = true;
          } else {
            context.lineTo(
              point.x,
              point.y
            );
          }
        });

        context.strokeStyle = color;
        context.lineWidth = lineWidth;

        context.lineCap = "round";
        context.lineJoin = "round";

        context.stroke();
      }

      if (validPixels.length >= 2) {
        // Contour blanc
        drawPath(pixels, "#ffffff", 8);
        drawPath(pixels, "#2563eb", 4);
      }

      if (pixelsAmeliore.filter(function(p){return p!==null;}).length >= 2) {
        drawPath(pixelsAmeliore, "#ffffff", 8);
        drawPath(pixelsAmeliore, "#dc2626", 4);
      }

      // ----------------------------------------------
      // Points individuels sur la trajectoire
      // ----------------------------------------------

      if (positions.length > 1) {
        pixels.slice(1, -1).forEach(
          function(point) {
            if (!point) return;

            context.beginPath();

            context.arc(
              point.x,
              point.y,
              2.5,
              0,
              Math.PI * 2
            );

            context.fillStyle = "#2563eb";
            context.fill();
          }
        );
      }

      // ----------------------------------------------
      // Origine candidate pendant le choix sur carte
      // ----------------------------------------------
      if (candidateOrigin !== null) {
        const candidatePixel = projectionOverlay.getProjection()
          .fromLatLngToContainerPixel(
            new google.maps.LatLng(candidateOrigin.lat, candidateOrigin.lng)
          );
        drawDot(candidatePixel, 9, "#f59e0b", "#92400e");
      }

      // ----------------------------------------------
      // Départ vert
      // ----------------------------------------------

      const start = pixels[0];

      drawDot(
        start,
        6,
        "#22c55e",
        "#166534"
      );

      // ----------------------------------------------
      // Position actuelle rouge
      // ----------------------------------------------

      const current =
        pixels[pixels.length - 1];

      if (positions.length > 1) {
        drawDot(
          current,
          7,
          "#ef4444",
          "#991b1b"
        );
      }

      const improvedCurrent = pixelsAmeliore[pixelsAmeliore.length - 1];
      if (positionsAmeliore.length > 1) {
        drawDot(improvedCurrent, 7, "#dc2626", "#991b1b");
      }
      updateDebug("Canvas : " + positions.length + " points · A vs " + selectedVariant);
    }

    // --------------------------------------------------
    // Éviter plusieurs redessins simultanés.
    // --------------------------------------------------

    function scheduleDraw() {
      if (drawRequested) return;

      drawRequested = true;

      window.requestAnimationFrame(
        drawTrajectory
      );
    }

    // --------------------------------------------------
    // Initialisation Google Maps
    // --------------------------------------------------

    function initMap() {
      try {
        map = new google.maps.Map(
          document.getElementById("map"),
          {
            center: origin,
            zoom: 20,

            mapTypeId: "roadmap",
            heading: 0,
            tilt: 0,

            zoomControl: true,
            streetViewControl: false,
            mapTypeControl: false,
            fullscreenControl: false,
            rotateControl: false,

            gestureHandling: "greedy"
          }
        );

        // ----------------------------------------------
        // OverlayView est utilisé uniquement pour
        // obtenir la projection géographique.
        //
        // Le dessin réel est fait dans notre Canvas.
        // ----------------------------------------------

        projectionOverlay =
          new google.maps.OverlayView();

        projectionOverlay.onAdd = function() {
          // Aucun élément Google Maps à ajouter.
        };

        projectionOverlay.draw = function() {
          const projection =
            this.getProjection();

          if (!projection) return;

          projectionReady = true;

          scheduleDraw();

          if (!readySent) {
            readySent = true;
            notify("ready");
          }
        };

        projectionOverlay.onRemove = function() {
          projectionReady = false;
        };

        projectionOverlay.setMap(map);

        // Un clic sur la carte ne change PAS le départ directement.
        // Il choisit seulement un candidat, à confirmer dans React Native.
        map.addListener("click", function(event) {
          if (!selectionMode || !event.latLng) return;
          candidateOrigin = {
            lat: event.latLng.lat(),
            lng: event.latLng.lng()
          };
          notify("origin_candidate", candidateOrigin);
          scheduleDraw();
        });

        // ----------------------------------------------
        // Recalculer les pixels quand la carte
        // est déplacée ou zoomée.
        // ----------------------------------------------

        map.addListener(
          "bounds_changed",
          scheduleDraw
        );

        map.addListener(
          "idle",
          scheduleDraw
        );

        window.addEventListener(
          "resize",
          scheduleDraw
        );

        updateDebug("Carte initialisée");

      } catch (error) {
        notify("error", String(error));
      }
    }

    // --------------------------------------------------
    // Ajouter une position depuis React Native
    // --------------------------------------------------

    window.mi12SetTrajectories = function(data) {
      if (typeof data === "string") {
        try { data = JSON.parse(data); } catch (e) { return; }
      }
      function normalizePositions(xs) {
        if (!Array.isArray(xs) || xs.length === 0) return [{x:0,y:0}];
        return xs.map(function(p){ return {x:p.x,y:p.y}; });
      }
      positions = normalizePositions(data.baseline);
      selectedVariant = data.selectedVariant || "cadenceRaw";
      positionsAmeliore = normalizePositions(data.selected);
      scheduleDraw();
      if (map) map.panTo(positionToLatLng(positionsAmeliore[positionsAmeliore.length-1]));
    };

    // --------------------------------------------------
    // Configuration manuelle du départ (depuis React Native)
    // --------------------------------------------------
    window.mi12SetSelectionMode = function(enabled) {
      selectionMode = !!enabled;
      if (!selectionMode) candidateOrigin = null;
      scheduleDraw();
    };

    window.mi12ClearOriginCandidate = function() {
      candidateOrigin = null;
      scheduleDraw();
    };

    window.mi12SetOrigin = function(point) {
      if (!point || !Number.isFinite(point.lat) ||
          !Number.isFinite(point.lng) ||
          Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) return;
      origin = { lat: point.lat, lng: point.lng };
      candidateOrigin = null;
      selectionMode = false;
      if (map) map.panTo(origin);
      scheduleDraw();
    };

    // --------------------------------------------------
    // Gestion des erreurs
    // --------------------------------------------------

    window.mi12MapError = function() {
      notify(
        "error",
        "Chargement Google Maps impossible"
      );
    };
  </script>

  <script
    async
    defer
    src="https://maps.googleapis.com/maps/api/js?key=${key}&callback=initMap"
    onerror="window.mi12MapError()">
  </script>
</body>
</html>
`;
}

export default function LocalizationMapV23() {
  const webRef = useRef<WebView<{}>>(null);
  const [webReady, setWebReady] = useState(false);
  const [status, setStatus] = useState("Initialisation des capteurs...");
  const [heading, setHeading] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [records, setRecords] = useState<Step[]>([]);
  const [lastMode, setLastMode] = useState<HeadingMode>("lissage");
  const [variant, setVariant] = useState<Variant>("cadenceRaw");
  const [origin, setOrigin] = useState<GeoPoint>({lat: START_LAT, lng: START_LNG});
  const originRef = useRef<GeoPoint>({lat: START_LAT, lng: START_LNG});
  const [choosingOrigin, setChoosingOrigin] = useState(false);
  const [candidateOrigin, setCandidateOrigin] = useState<GeoPoint | null>(null);
  const variantRef = useRef<Variant>("cadenceRaw");

  const runningRef = useRef(false);
  const headingRef = useRef<number | null>(null);
  const headingBufferRef = useRef<number[]>([]);
  const accelerationRef = useRef<number[]>([]);
  const armedRef = useRef(true);
  const lastStepRef = useRef<number | null>(null);
  const cadenceRef = useRef<number | null>(null);
  const previousStepMeanRef = useRef<number | null>(null);
  const previousRawRef = useRef<number | null>(null);
  const recentHeadingsRef = useRef<number[]>([]);
  const holdRef = useRef(0);
  const recordsRef = useRef<Step[]>([]);
  const baselineRef = useRef<XY>(ZERO);
  const improvedRef = useRef<XY>(ZERO);
  const cadenceRawRef = useRef<XY>(ZERO);
  const fixedAdaptiveRef = useRef<XY>(ZERO);
  const startedAtRef = useRef<number | null>(null);
  const stoppedAtRef = useRef<number | null>(null);
  const [durationS, setDurationS] = useState(0);

  const mapHtml = useMemo(() => makeMapHtml(MAPS_API_KEY), []);
  const mapReadyRef = useRef(false);
  const injectMap = useCallback((list: Step[], selectedVariant: Variant = variantRef.current) => {
    if (!mapReadyRef.current) return;
    const baseline = [ZERO, ...list.map(s => s.baseline)];
    const selected = [ZERO, ...list.map(s =>
      selectedVariant === "cadenceRaw" ? s.cadenceRaw :
      selectedVariant === "fixedAdaptive" ? s.fixedAdaptive : s.improved)];
    const payload = JSON.stringify({ baseline, selected, selectedVariant });
    webRef.current?.injectJavaScript(
      `window.mi12SetTrajectories(${JSON.stringify(payload)});true;`
    );
  }, []);

  function injectMapCommand(name: "mi12SetOrigin" | "mi12SetSelectionMode" | "mi12ClearOriginCandidate", arg: GeoPoint | boolean | null) {
    if (!mapReadyRef.current) return;
    webRef.current?.injectJavaScript(`window.${name}(${JSON.stringify(arg)});true;`);
  }

  function openOriginPicker() {
    if (runningRef.current || recordsRef.current.length > 0) {
      Alert.alert("Départ verrouillé", "Arrêtez l'essai puis appuyez sur Reset avant de changer le départ.");
      return;
    }
    if (!mapReadyRef.current) {
      Alert.alert("Carte indisponible", "Attendez que Google Maps soit chargé.");
      return;
    }
    setCandidateOrigin(null);
    setChoosingOrigin(true);
    injectMapCommand("mi12SetSelectionMode", true);
    setStatus("Touchez la carte pour choisir un nouveau départ");
  }

  function cancelOriginPicker() {
    setChoosingOrigin(false);
    setCandidateOrigin(null);
    injectMapCommand("mi12SetSelectionMode", false);
    setStatus("Choix du départ annulé");
  }

  function confirmOrigin() {
    if (!candidateOrigin || runningRef.current || recordsRef.current.length > 0) return;
    const confirmed = { ...candidateOrigin };
    originRef.current = confirmed;
    setOrigin(confirmed);
    setChoosingOrigin(false);
    setCandidateOrigin(null);
    injectMapCommand("mi12SetOrigin", confirmed);
    injectMap([]);
    setStatus("Nouveau départ validé — prêt pour Start");
  }

  function restoreDefaultOrigin() {
    if (runningRef.current || recordsRef.current.length > 0) {
      Alert.alert("Départ verrouillé", "Appuyez sur Reset avant de modifier le départ.");
      return;
    }
    const home = { lat: START_LAT, lng: START_LNG };
    originRef.current = home;
    setOrigin(home);
    setChoosingOrigin(false);
    setCandidateOrigin(null);
    injectMapCommand("mi12SetOrigin", home);
    injectMap([]);
    setStatus("Départ PG1 par défaut restauré");
  }

  function reset() {
    runningRef.current = false; setRunning(false);
    headingBufferRef.current = []; accelerationRef.current = [];
    armedRef.current = true; lastStepRef.current = null;
    cadenceRef.current = null; previousStepMeanRef.current = null;
    previousRawRef.current = null; recentHeadingsRef.current = [];
    holdRef.current = 0; recordsRef.current = [];
    baselineRef.current = ZERO; improvedRef.current = ZERO;
    cadenceRawRef.current = ZERO; fixedAdaptiveRef.current = ZERO;
    startedAtRef.current = null; stoppedAtRef.current = null;
    setRecords([]); setDurationS(0); setLastMode("lissage");
    injectMap([]); setStatus("Prêt pour un nouvel essai");
  }
  function start() {
    if (choosingOrigin) {
      Alert.alert("Départ non confirmé", "Validez ou annulez le choix du départ avant Start.");
      return;
    }
    if (headingRef.current === null) {
      Alert.alert("Cap iOS indisponible", "Attendez une mesure du cap avant Start.");
      return;
    }
    reset(); startedAtRef.current = Date.now();
    runningRef.current = true; setRunning(true); setStatus("Acquisition en cours...");
  }
  function stop() {
    if (!runningRef.current) return;
    runningRef.current = false; setRunning(false);
    stoppedAtRef.current = Date.now();
    setDurationS((stoppedAtRef.current - (startedAtRef.current ?? stoppedAtRef.current)) / 1000);
    setStatus("Essai terminé — comparez A avec B, C ou D");
  }

  useEffect(() => {
    let mounted = true;
    let accSub: ReturnType<typeof Accelerometer.addListener> | undefined;
    let headingSub: Location.LocationSubscription | undefined;
    async function init() {
      try {
        if (!(await Accelerometer.isAvailableAsync())) {
          if (mounted) setStatus("Accéléromètre indisponible"); return;
        }
        const permission = await Location.requestForegroundPermissionsAsync();
        if (!mounted) return;
        if (!permission.granted) { setStatus("Permission de localisation refusée"); return; }
        const sub = await Location.watchHeadingAsync(({magHeading}) => {
          if (!mounted || !Number.isFinite(magHeading) || magHeading < 0) return;
          const h = norm360(magHeading);
          headingRef.current = h; setHeading(h);
          if (runningRef.current) headingBufferRef.current.push(h);
        });
        if (!mounted) { sub.remove(); return; }
        headingSub = sub;
        Accelerometer.setUpdateInterval(ACC_INTERVAL_MS);
        accSub = Accelerometer.addListener(({x,y,z}) => {
          if (!mounted || !runningRef.current) return;
          const values = accelerationRef.current;
          values.push(Math.hypot(x,y,z) - 1);
          if (values.length > MOVING_AVERAGE_SIZE) values.shift();
          const smoothed = values.reduce((a,b)=>a+b,0)/values.length;
          if (smoothed <= REARM_THRESHOLD) armedRef.current = true;
          const now = Date.now(); const last = lastStepRef.current;
          if (!(armedRef.current && smoothed >= PEAK_THRESHOLD &&
              (last === null || now-last >= MIN_STEP_INTERVAL_MS))) return;
          const raw = headingRef.current;
          if (raw === null) return;
          armedRef.current = false;
          const intervalMs = last === null ? null : now-last;
          lastStepRef.current = now;
          // V2.1 : fréquence instantanée lissée; garde la première longueur à 0.70 m.
          let cadence = cadenceRef.current ?? CADENCE_REFERENCE;
          if (intervalMs !== null && intervalMs > 0 && intervalMs < MAX_CADENCE_INTERVAL_MS) {
            const observed = clamp(1000/intervalMs, 0.6, 3.0);
            cadence = cadenceRef.current === null ? observed :
              (1-CADENCE_ALPHA)*cadenceRef.current+CADENCE_ALPHA*observed;
            cadenceRef.current = cadence;
          }
          const adaptiveLength = clamp(FIXED_LENGTH+CADENCE_SLOPE*(cadence-CADENCE_REFERENCE),0.45,0.95);
          // V2.2a : même formule et mêmes états que l'essai Reprise.
          const buffer = headingBufferRef.current;
          const observations = buffer.length;
          const perStep = circularMean(buffer) ?? raw;
          headingBufferRef.current = [];
          recentHeadingsRef.current.push(perStep);
          if (recentHeadingsRef.current.length > THREE_STEP_WINDOW) recentHeadingsRef.current.shift();
          let smooth = circularMean(recentHeadingsRef.current) ?? perStep;
          const prevStep = previousStepMeanRef.current;
          const prevRaw = previousRawRef.current;
          const difference = prevStep === null ? 0 : Math.abs(deltaHeading(perStep,prevStep));
          const rawDiff = prevRaw === null ? 0 : Math.abs(deltaHeading(raw,prevRaw));
          const pauseTurn = observations > 0 && intervalMs !== null &&
            intervalMs >= PAUSE_INTERVAL_MS && prevRaw !== null && rawDiff >= TURN_THRESHOLD_DEG;
          const turn = observations > 0 && prevStep !== null &&
            (difference >= TURN_THRESHOLD_DEG || pauseTurn);
          previousStepMeanRef.current = perStep;
          previousRawRef.current = raw;
          if (turn) holdRef.current = TURN_HOLD_STEPS;
          if (pauseTurn) {
            recentHeadingsRef.current = [raw];
            smooth = raw;
          }
          let adaptiveHeading: number;
          let headingMode: HeadingMode;
          if (pauseTurn) {
            adaptiveHeading = raw; headingMode = "reprise";
          } else if (holdRef.current > 0) {
            adaptiveHeading = perStep; headingMode = "virage";
          } else {
            adaptiveHeading = smooth; headingMode = "lissage";
          }
          if (holdRef.current > 0) holdRef.current -= 1;
          const baseline = advance(baselineRef.current,FIXED_LENGTH,raw);
          const improved = advance(improvedRef.current,adaptiveLength,adaptiveHeading);
          const cadenceRaw = advance(cadenceRawRef.current,adaptiveLength,raw);
          const fixedAdaptive = advance(fixedAdaptiveRef.current,FIXED_LENGTH,adaptiveHeading);
          baselineRef.current = baseline; improvedRef.current = improved;
          cadenceRawRef.current = cadenceRaw; fixedAdaptiveRef.current = fixedAdaptive;
          const record: Step = {
            n:recordsRef.current.length+1,timeMs:now,intervalMs,headingSamples:observations,
            rawHeading:raw,stepHeading:perStep,smoothHeading:smooth,
            adaptiveHeading,headingMode,turnDetected:turn,pauseTurnDetected:pauseTurn,
            cadenceHz:cadence,fixedLength:FIXED_LENGTH,adaptiveLength,
            baseline,cadenceRaw,fixedAdaptive,improved,
          };
          recordsRef.current.push(record);
          setRecords([...recordsRef.current]); setLastMode(headingMode);
          injectMap(recordsRef.current);
        });
        if (mounted) setStatus("Prêt — quatre variantes, même origine");
      } catch(e) { if(mounted) setStatus(`Erreur capteurs : ${String(e)}`); }
    }
    void init();
    return () => { mounted=false; runningRef.current=false; accSub?.remove(); headingSub?.remove(); };
  },[injectMap]);

  async function exportCsv() {
    if (recordsRef.current.length === 0) { Alert.alert("Aucune donnée", "Marchez quelques pas."); return; }
    const csv = [
      "Pas,Temps_ms,Intervalle_ms,Obs_cap,Cadence_Hz,L_fixe_m,L_cadence_m,Cap_brut_deg,Cap_pas_deg,Cap_3pas_deg,Cap_adaptatif_deg,Mode_adaptatif,Virage,Reprise,Base_x_m,Base_y_m,CadenceRaw_x_m,CadenceRaw_y_m,FixedAdaptive_x_m,FixedAdaptive_y_m,Ameliore_x_m,Ameliore_y_m,Depart_lat,Depart_lng",
      ...recordsRef.current.map(s=>[
        s.n,s.timeMs,s.intervalMs??"",s.headingSamples,fmt(s.cadenceHz,4),
        fmt(s.fixedLength,4),fmt(s.adaptiveLength,4),fmt(s.rawHeading,4),
        fmt(s.stepHeading,4),fmt(s.smoothHeading,4),fmt(s.adaptiveHeading,4),
        s.headingMode,s.turnDetected?1:0,s.pauseTurnDetected?1:0,
        fmt(s.baseline.x,4),fmt(s.baseline.y,4),
        fmt(s.cadenceRaw.x,4),fmt(s.cadenceRaw.y,4),
        fmt(s.fixedAdaptive.x,4),fmt(s.fixedAdaptive.y,4),
        fmt(s.improved.x,4),fmt(s.improved.y,4),
        originRef.current.lat.toFixed(8),originRef.current.lng.toFixed(8),
      ].join(","))
    ].join("\n");
    try { await Share.share({ title:"MI12 V2.3 — PDR PG1",message:csv }); }
    catch(e){Alert.alert("Export impossible",String(e));}
  }
  const last = records[records.length-1];
  const b = last?.baseline ?? ZERO;
  const v = last?.improved ?? ZERO;
  const bOnly = last?.cadenceRaw ?? ZERO;
  const cOnly = last?.fixedAdaptive ?? ZERO;
  const selectedPosition = variant === "cadenceRaw" ? bOnly : variant === "fixedAdaptive" ? cOnly : v;
  const selectedDistance = variant === "fixedAdaptive" ? records.length*FIXED_LENGTH : records.reduce((sum,s)=>sum+s.adaptiveLength,0);
  const pathBase = records.length*FIXED_LENGTH;
  const pauseCount = records.filter(s=>s.pauseTurnDetected).length;
  return (
    <ScrollView contentContainerStyle={styles.root}>
      <Text style={styles.title}>MI12 — V2.3 · Intégration PDR</Text>
      <Text style={styles.subtitle}>PG1 · Départ choisi sur la carte · Sans GPS</Text>
      <Text style={styles.status}>{status} {webReady ? "· Carte prête" : "· Carte en attente"}</Text>
      <View style={styles.legend}>
        <Text style={styles.blue}>● V1.2 : fixe 0,70 m + cap brut</Text>
        <Text style={styles.red}>● Comparaison : {VARIANT_LABEL[variant]}</Text>
        <Text style={styles.green}>● Départ commun</Text>
      </View>
      <View style={styles.variantControl}>
        {(["cadenceRaw", "fixedAdaptive", "cadenceAdaptive"] as Variant[]).map(k => (
          <Pressable key={k} disabled={false}
            onPress={() => {variantRef.current=k; setVariant(k); injectMap(recordsRef.current,k);}}
            style={[styles.variantButton, variant===k && styles.variantSelected]}>
            <Text style={[styles.variantText, variant===k && styles.variantSelectedText]}>
              {k==="cadenceRaw"?"B · Cadence + Raw":k==="fixedAdaptive"?"C · Fixe + Adaptatif":"D · Cadence + Adaptatif"}
            </Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.departPanel}>
        <Text style={styles.departTitle}>Départ géographique commun</Text>
        <Text style={styles.departCoord}>Lat : {origin.lat.toFixed(8)}   ·   Lng : {origin.lng.toFixed(8)}</Text>
        {choosingOrigin ? (
          <>
            <Text style={styles.departHint}>Touchez le lieu de départ réel sur la carte. Le point orange est un aperçu ; confirmez ensuite.</Text>
            <Text style={styles.departCoord}>{candidateOrigin ? `Sélection : ${candidateOrigin.lat.toFixed(8)}, ${candidateOrigin.lng.toFixed(8)}` : "Touchez la carte pour placer le point orange"}</Text>
            <View style={styles.departButtons}>
              <Pressable disabled={!candidateOrigin} onPress={confirmOrigin} style={[styles.departButton, styles.confirmOrigin, !candidateOrigin && styles.disabled]}>
                <Text style={styles.departButtonText}>Confirmer le départ</Text>
              </Pressable>
              <Pressable onPress={cancelOriginPicker} style={[styles.departButton, styles.cancelOrigin]}>
                <Text style={styles.departButtonText}>Annuler</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <View style={styles.departButtons}>
            <Pressable onPress={openOriginPicker} disabled={running || records.length > 0} style={[styles.departButton, styles.chooseOrigin, (running || records.length > 0) && styles.disabled]}>
              <Text style={styles.departButtonText}>Choisir le départ</Text>
            </Pressable>
            <Pressable onPress={restoreDefaultOrigin} disabled={running || records.length > 0} style={[styles.departButton, styles.cancelOrigin, (running || records.length > 0) && styles.disabled]}>
              <Text style={styles.departButtonText}>Départ PG1</Text>
            </Pressable>
          </View>
        )}
      </View>
      <View style={styles.map}>
        <WebView<{}>
          ref={webRef} originWhitelist={["*"]} source={{html:mapHtml,baseUrl:"https://localhost/"}}
          javaScriptEnabled domStorageEnabled
          onLoadStart={() => { mapReadyRef.current = false; setWebReady(false); }}
          onMessage={(event) => {
            try {
              const msg = JSON.parse(event.nativeEvent.data);
              if (msg.type === "ready") {
                mapReadyRef.current = true;
                setWebReady(true);
                injectMapCommand("mi12SetOrigin", originRef.current);
                if (choosingOrigin) injectMapCommand("mi12SetSelectionMode", true);
                injectMap(recordsRef.current);
              } else if (msg.type === "origin_candidate") {
                if (choosingOrigin && !runningRef.current && recordsRef.current.length === 0 &&
                    msg.message && Number.isFinite(msg.message.lat) && Number.isFinite(msg.message.lng)) {
                  setCandidateOrigin({lat: msg.message.lat, lng: msg.message.lng});
                }
              } else if (msg.type === "error") {
                setStatus("Erreur carte : " + String(msg.message));
              }
            } catch { /* message non reconnu */ }
          }}
          onError={(event) => setStatus("Erreur WebView : " + event.nativeEvent.description)}
          style={{flex:1}} mixedContentMode="compatibility"
        />
      </View>
      {!MAPS_API_KEY && <Text style={styles.warning}>Carte : clé absente. Définir EXPO_PUBLIC_GOOGLE_MAPS_KEY dans .env (ou recopier la configuration de la page V1.2).</Text>}
      <View style={styles.controls}>
        <Pressable style={[styles.button,styles.start,running&&styles.disabled]} disabled={running} onPress={start}><Text style={styles.buttonText}>Start</Text></Pressable>
        <Pressable style={[styles.button,styles.stop,!running&&styles.disabled]} disabled={!running} onPress={stop}><Text style={styles.buttonText}>Stop</Text></Pressable>
        <Pressable style={[styles.button,styles.reset]} onPress={reset}><Text style={styles.buttonText}>Reset</Text></Pressable>
      </View>
      <View style={styles.panel}>
        <Text style={styles.section}>Même acquisition · Quatre calculs (A/B/C/D)</Text>
        <Text>Pas détectés : {records.length}   |   Cap iOS : {heading===null?'--':fmt(heading,1)+'°'}</Text>
        <Text>Durée start–stop : {running?'En cours':fmt(durationS,1)+' s'}</Text>
        <Text>Mode du cap : {lastMode}   |   Reprises : {pauseCount}</Text>
        <Text style={styles.blue}>V1.2 — Distance cumulée : {fmt(pathBase)} m</Text>
        <Text style={styles.blue}>V1.2 — Fin ({fmt(b.x)}, {fmt(b.y)}) m</Text>
        <Text style={styles.blue}>V1.2 — Fermeture relative : {fmt(distance(b))} m</Text>
        <Text style={styles.red}>{VARIANT_LABEL[variant]} — Distance : {fmt(selectedDistance)} m</Text>
        <Text style={styles.red}>Fin ({fmt(selectedPosition.x)}, {fmt(selectedPosition.y)}) m</Text>
        <Text style={styles.red}>Fermeture : {fmt(distance(selectedPosition))} m</Text>
        <Text style={styles.note}>Comparaison des fermetures (même acquisition) :</Text>
        <Text>A · Fixe + Raw : {fmt(distance(b))} m</Text>
        <Text>B · Cadence + Raw : {fmt(distance(bOnly))} m</Text>
        <Text>C · Fixe + Adaptatif : {fmt(distance(cOnly))} m</Text>
        <Text>D · Cadence + Adaptatif : {fmt(distance(v))} m</Text>
        <Text style={styles.note}>La fermeture n'est une erreur de retour que si vous terminez au point de départ réel. Une petite fermeture ne garantit pas la précision absolue.</Text>
      </View>
      <Pressable style={[styles.button,styles.export]} onPress={()=>void exportCsv()}><Text style={styles.buttonText}>Partager CSV par pas</Text></Pressable>
      <Text style={styles.note}>Le départ géographique est appliqué aux quatre variantes. Les coordonnées CSV sont enregistrées pour reproduire l'alignement sur la carte. Le départ reste verrouillé pendant un essai.</Text>
      <Text style={styles.note}>Exigence d'utilisation : smartphone stable par rapport au corps, axe de référence aligné avec la marche. Les paramètres de cadence et de virage restent exploratoires.</Text>
    </ScrollView>
  );
}
const styles = StyleSheet.create({
  root:{padding:14,paddingBottom:40,gap:12,backgroundColor:'#f8fafc'},
  title:{fontSize:20,fontWeight:'700',color:'#0f172a'},
  subtitle:{fontSize:12,color:'#475569'},status:{color:'#334155',fontSize:13},
  departPanel:{backgroundColor:'#fff',padding:10,borderRadius:10,gap:6},
  departTitle:{fontSize:14,fontWeight:'700',color:'#0f172a'},
  departCoord:{fontSize:12,color:'#334155'},
  departHint:{fontSize:12,color:'#92400e'},
  departButtons:{flexDirection:'row',gap:8},
  departButton:{flex:1,paddingVertical:10,paddingHorizontal:7,borderRadius:8,alignItems:'center',justifyContent:'center'},
  chooseOrigin:{backgroundColor:'#0f766e'},
  confirmOrigin:{backgroundColor:'#15803d'},
  cancelOrigin:{backgroundColor:'#64748b'},
  departButtonText:{color:'#fff',fontWeight:'700',fontSize:12,textAlign:'center'},
  legend:{backgroundColor:'#fff',padding:10,borderRadius:8,gap:4},
  blue:{color:'#2563eb',fontWeight:'600'},red:{color:'#dc2626',fontWeight:'600'},
  green:{color:'#16a34a',fontWeight:'600'},map:{height:370,backgroundColor:'#fff',borderRadius:10,overflow:'hidden'},
  warning:{fontSize:12,color:'#b45309'},controls:{flexDirection:'row',gap:8},
  button:{padding:12,borderRadius:8,alignItems:'center',justifyContent:'center'},
  start:{flex:1,backgroundColor:'#15803d'},stop:{flex:1,backgroundColor:'#b91c1c'},
  reset:{flex:1,backgroundColor:'#475569'},disabled:{opacity:.4},
  export:{backgroundColor:'#334155'},buttonText:{color:'#fff',fontWeight:'700'},
  panel:{padding:12,backgroundColor:'#fff',borderRadius:10,gap:6},
  variantControl:{flexDirection:"row",gap:5},
  variantButton:{flex:1,borderRadius:8,borderWidth:1,borderColor:"#cbd5e1",backgroundColor:"#fff",paddingVertical:9,paddingHorizontal:5},
  variantSelected:{backgroundColor:"#fee2e2",borderColor:"#dc2626"},
  variantText:{textAlign:"center",fontSize:10,color:"#475569",fontWeight:"600"},
  variantSelectedText:{color:"#b91c1c"},
  section:{fontSize:15,fontWeight:'700',color:'#0f172a'},
  note:{fontSize:12,color:'#64748b',lineHeight:18},
});
