import { Stack } from "expo-router";

export default function RootLayout() {
  return (
    <Stack>
      <Stack.Screen name="index" options={{ title: "MI12 - Dead Reckoning" }} />
      <Stack.Screen name="map-test" options={{ title: "Google Maps Test" }} />
      <Stack.Screen
        name="step-test"
        options={{ title: "Step Detection Test" }}
      />
      <Stack.Screen name="compass-test" options={{ title: "Compass Test" }} />
      <Stack.Screen
        name="localization-test"
        options={{ title: "Localisation 2D" }}
      />
      <Stack.Screen name="localization-map" options={{ headerShown: false }} />
      <Stack.Screen
        name="stride-model-test"
        options={{ title: "V2.1 — Longueur du pas" }}
      />
      <Stack.Screen
        name="heading-smoothing-test"
        options={{ title: "V2.2a — Oscillations du cap" }}
      />
      <Stack.Screen
        name="localization-map-v23"
        options={{ title: "V2.3 - PDR PG1" }}
      />
      <Stack.Screen
        name="localization-map-v24"
        options={{
          title: "V2.4 — PG1 Comparaison",
          headerShown: false,
        }}
      />
    </Stack>
  );
}
