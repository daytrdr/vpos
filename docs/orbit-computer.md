# Connect a Linux desktop to Orbit

Orbit can suggest one step at a time on the real 1440 × 900 desktop. The local preview still works without a VM. This pilot requires an Orbit Computer image, its owner SSH key, and a trusted single-user Mac or Linux computer with Python 3.10+, OpenSSH and a current Chromium browser. The launcher is pinned to `https://ai.brandondement.net`. This release supports one desktop and one browser tab per launcher.

## Pair the computer

1. Deploy the Orbit Computer image. Allow inbound SSH from your IP. Keep all desktop and viewer ports closed at the provider. Verify the SSH host fingerprint against the provider's console.
2. Close any existing local viewer tunnel. From the Orbit Computer folder, run the [launcher](../scripts/orbit-computer/connect-orbit) below. Replace SERVER_IP with the VM address or a trusted SSH alias. Omit `-i` when SSH already selects the correct key.

   ```sh
   ./connect-orbit SERVER_IP -i ~/.ssh/id_ed25519
   ```

3. Open [the owner viewer](http://127.0.0.1:6080/). Close private tabs and documents. Choose **Share control** and confirm the ten-minute window. Keep this viewer open. It shows the live desktop and provides **Take control**.
4. Open [Orbit](https://ai.brandondement.net/orbit) on the same laptop. Choose **Computer → Connect**, paste the terminal's single-use code into **Pairing code** and choose **Pair computer**. If prompted, allow this site to access the local network. Keep the code out of chat and the task field.
5. Type a task such as “Open Notes and write a packing list.” Review the snapshot and choose **Send screen for next step**. Orbit sends one image, the task and up to twelve recent approved input descriptions to the selected Opus 5.5 High profile. The configured gateway and provider may retain requests and charge for them. There is no background screen upload.
6. Check the exact text, shortcut or marked coordinates. Choose **Apply once** or **Dismiss**. Use **Refresh** after manual edits or while an application starts. Repeat from the updated screen. Each applied step changes the real VM and may have lasting consequences. Stop and take over for sensitive work.

## Stop or recover

- **Take control** in the viewer revokes the VM's assistant grant. **Disconnect** in Orbit closes the client. Close the SSH tunnel with Ctrl+C in the terminal. Ending sharing will leave already-started work and applications running.
- The viewer and pairing service listen only on laptop loopback ports 6080 and 6081. Other local users and processes on this laptop are part of the trust boundary. Never publish, reverse proxy or forward these ports to other machines.
- If a grant expires, the viewer closes or the client heartbeat stops, pair again with a new code. Switching away from the Computer panel or changing profiles also closes the client. An inference already sent may finish and be billed. Its response cannot operate the guest by itself.
- If the screen changes between review and application, refresh and ask again. Every pixel is checked, so even a minute change on the clock can require a new review. Pause videos and animations before requesting a step. If a connection fails during input, check the live viewer before repeating it.
- Keep the SSH key on the laptop. The launcher opens an owner tunnel and one restricted RFB stream via the existing SSH connection. The browser talks only to that local launcher. The hosted workspace receives no connection details from this flow. Chat, scheduled briefs, desktop tasks and saved memory stay separate.

## Verification

Run `python3 scripts/orbit-computer/test_link.py` for the offline launcher checks. The browser tests cover explicit frame submission, stale review, disconnect and uncertain writes. The integration harness intercepts the actual model request, verifies the profile and effort, and checks that a step neither starts a chat nor enables tools. For an end-to-end check, boot a disposable clone with a new SSH key, pair, submit a harmless task, dismiss the first proposal, then approve one input and verify it in the owner viewer. Revoke the grant while a proposal is open and verify that the snapshot clears.
