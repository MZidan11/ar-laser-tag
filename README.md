# AR Laser Tag – web version

This version plays in the phone's browser. Nothing to install and no laptop needed.

- **Android (Chrome):** full camera AR. You walk around and your position is tracked.
- **iPhone and other phones:** camera view, aiming by tilting the phone. These phones can't track walking, so you pick a spot and stay near it.

## How to play

1. Open `pad.html`, print it and lay it flat on the floor. A taped X works too.
2. One phone taps **Host a new game** and reads out the 4-letter room code.
3. Everyone else types the code and taps **Join**.
4. **Android:** stand on the pad, face its arrow, hold the phone upright, tap **START AR** and keep still for 2 seconds.
5. **iPhone:** set where you'll stand (metres in front of and to the right of the pad), go there, face the same way as the pad's arrow, and tap **START**. Allow camera and motion access.
6. To shoot, tap the screen or hold **FIRE**. Four hits eliminate a player, and respawn takes 8 seconds.
7. If the yellow ring on the floor no longer sits on the real pad, walk back to the pad and tap **Re-align**.

## How it works

- `game.js` holds the game rules: HP, ammo, reload, respawn, teams, and the hit check (a ray from your phone against each player's body capsule, rewound to the moment you fired). It runs on the **host phone**.
- `app.js` handles the AR view, the rifle, the HUD and the networking. Phones exchange messages through a free public MQTT relay (EMQX, with HiveMQ and Mosquitto as backups), on a topic named after the room code.
- Add `?local` to the address to test in several tabs on one device without the relay.

## Limits

- The public relay is shared and unencrypted, so use it for testing only. Anyone who guesses the room code could listen in. For real events, run your own relay or use the Unity version with the LAN server.
- If the host closes the page, the game stops.
- Alignment is only as good as how carefully each player stands on the pad facing the arrow. Expect about 20–50 cm of error, which the generous hitboxes absorb.
