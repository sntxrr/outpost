package doctor

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/aihelper"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

const embeddingsProbeTimeout = 10 * time.Second

var errInvalidPrivateOriginsJSON = errors.New("invalid private_origins_json")

func checkEmbeddings(
	ctx context.Context,
	cfg *config.Config,
	store *db.Store,
	cryptoSvc *crypto.Service,
	schemaCurrent bool,
	goos string,
	lookPathFn system.LookPathFunc,
	statFn func(string) (fs.FileInfo, error),
	accessFn func(string, AccessMode) error,
	embeddingsNet outbound.Network,
) Check {
	const id = "embeddings"

	rawURL := strings.TrimSpace(cfg.AI.Embeddings.URL)
	rawModelFile := strings.TrimSpace(cfg.AI.Embeddings.ModelFile)
	if rawURL != "" && rawModelFile != "" {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Both %s and %s are configured; choose either external URL or built-in helper mode", config.AIEmbeddingsURLKey, config.AIEmbeddingsModelFileKey),
			Fix:     "Clear either OUTPOST_AI_EMBEDDINGS_URL or OUTPOST_AI_EMBEDDINGS_MODEL_FILE so only one embeddings mode is active.",
		}
	}

	switch cfg.AI.Embeddings.Mode() {
	case config.AIEmbeddingsDisabled:
		// Missing optional llama-server must never fail or warn when embeddings are disabled.
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: "Semantic search embeddings are disabled (neither ai.embeddings.model_file nor ai.embeddings.url is configured)",
		}
	case config.AIEmbeddingsBuiltIn:
		return checkBuiltInEmbeddings(cfg, goos, lookPathFn, statFn, accessFn)
	case config.AIEmbeddingsExternal:
		return checkExternalEmbeddings(ctx, cfg, store, cryptoSvc, schemaCurrent, embeddingsNet)
	default:
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Unknown embeddings mode %q", cfg.AI.Embeddings.Mode()),
			Fix:     "Check ai.embeddings.* configuration settings and re-run 'outpost doctor'.",
		}
	}
}

func checkBuiltInEmbeddings(
	cfg *config.Config,
	goos string,
	lookPathFn system.LookPathFunc,
	statFn func(string) (fs.FileInfo, error),
	accessFn func(string, AccessMode) error,
) Check {
	const id = "embeddings"

	var problems []string
	var fixes []string
	addProblem := func(msg, fix string) {
		problems = append(problems, msg)
		if fix != "" {
			fixes = append(fixes, fix)
		}
	}

	llamaPath, llamaErr := lookPathFn(aihelper.DefaultBinaryName)
	if llamaErr != nil {
		addProblem(
			fmt.Sprintf("%s binary not found on PATH", aihelper.DefaultBinaryName),
			"Install llama-server on PATH (or use the official Outpost Docker image), configure an external endpoint via OUTPOST_AI_EMBEDDINGS_URL, or clear OUTPOST_AI_EMBEDDINGS_MODEL_FILE to disable embeddings.",
		)
	}

	if goos == "linux" {
		if _, err := lookPathFn("prlimit"); err != nil {
			addProblem(
				"prlimit not found on PATH (required on Linux to enforce memory limits on llama-server)",
				"Install util-linux (prlimit) or use the official Outpost Docker image.",
			)
		}
	}

	rawModelFile := strings.TrimSpace(cfg.AI.Embeddings.ModelFile)
	modelPath := cfg.AIEmbeddingsModelPath()
	modelsDir := filepath.Clean(cfg.AIModelsDir())

	if invalidModelFilePath(rawModelFile, modelsDir, modelPath) {
		addProblem(
			fmt.Sprintf("Configured model file %q is invalid or escapes %s", rawModelFile, modelsDir),
			fmt.Sprintf("Set OUTPOST_AI_EMBEDDINGS_MODEL_FILE to a GGUF file path inside %s without '..' traversal.", modelsDir),
		)
	} else {
		info, err := statFn(modelPath)
		switch {
		case err != nil && errors.Is(err, os.ErrNotExist):
			addProblem(
				fmt.Sprintf("Embedding model file %s does not exist", modelPath),
				fmt.Sprintf("Download or place the GGUF model file at %s (inside %s), or update OUTPOST_AI_EMBEDDINGS_MODEL_FILE.", modelPath, modelsDir),
			)
		case err != nil:
			addProblem(
				fmt.Sprintf("Cannot inspect embedding model file %s: %s", modelPath, oneLine(err.Error())),
				fmt.Sprintf("Check permissions and path for %s.", modelPath),
			)
		case !info.Mode().IsRegular():
			addProblem(
				fmt.Sprintf("Embedding model path %s is not a regular file", modelPath),
				fmt.Sprintf("Point OUTPOST_AI_EMBEDDINGS_MODEL_FILE to a regular GGUF file (for example inside %s).", modelsDir),
			)
		case info.Size() == 0:
			addProblem(
				fmt.Sprintf("Embedding model file %s is empty (0 bytes)", modelPath),
				fmt.Sprintf("Re-download the GGUF model file to %s and verify its checksum.", modelPath),
			)
		default:
			if aerr := accessFn(modelPath, AccessRead); aerr != nil {
				addProblem(
					fmt.Sprintf("Embedding model file %s is not readable by the current user", modelPath),
					fmt.Sprintf("Grant read permission on %s to the Outpost user (for example: chmod 0644 %s).", modelPath, modelPath),
				)
			}
		}
	}

	if len(problems) > 0 {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Built-in embeddings helper is not ready: %s", strings.Join(problems, "; ")),
			Fix:     strings.Join(fixes, " "),
		}
	}

	if goos == "linux" {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("Built-in embeddings ready (llama-server at %s, prlimit on PATH, model %s at %s; static check only)", llamaPath, cfg.AI.Embeddings.EffectiveModel(), modelPath),
		}
	}
	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("Built-in embeddings ready (llama-server at %s, model %s at %s; static check only)", llamaPath, cfg.AI.Embeddings.EffectiveModel(), modelPath),
	}
}

func invalidModelFilePath(raw, modelsDir, resolved string) bool {
	if raw == "" || resolved == "" || strings.ContainsRune(raw, 0) || strings.ContainsRune(raw, '\\') || strings.HasSuffix(raw, "/") {
		return true
	}
	for _, seg := range strings.Split(raw, "/") {
		if seg == ".." {
			return true
		}
	}
	if filepath.IsAbs(raw) {
		cleaned := filepath.Clean(raw)
		return cleaned == string(filepath.Separator) || cleaned == "." || cleaned == ".."
	}
	cleanedResolved := filepath.Clean(resolved)
	return cleanedResolved == modelsDir || !pathWithinDir(modelsDir, cleanedResolved)
}

func checkExternalEmbeddings(
	ctx context.Context,
	cfg *config.Config,
	store *db.Store,
	cryptoSvc *crypto.Service,
	schemaCurrent bool,
	embeddingsNet outbound.Network,
) Check {
	const id = "embeddings"

	rawURL := strings.TrimSpace(cfg.AI.Embeddings.URL)
	u, err := outbound.AIURL(rawURL)
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings URL %q is invalid or blocked by the Instance outbound policy: %s", rawURL, oneLine(err.Error())),
			Fix:     "Set OUTPOST_AI_EMBEDDINGS_URL to a loopback URL (127.0.0.1/localhost), an Admin-approved private DNS/Docker origin (for example http://ollama:11434), or a public HTTPS API URL; raw private IP literals and metadata addresses are forbidden.",
		}
	}

	model := strings.TrimSpace(cfg.AI.Embeddings.Model)
	if model == "" {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings URL %s is configured without %s", rawURL, config.AIEmbeddingsModelKey),
			Fix:     "Set OUTPOST_AI_EMBEDDINGS_MODEL (or ai.embeddings.model in outpost.toml) to the model name served by the endpoint.",
		}
	}

	var decrypt func(recordID, purpose, encodedEnvelope string) ([]byte, error)
	if cryptoSvc != nil {
		decrypt = func(recordID, purpose, encodedEnvelope string) ([]byte, error) {
			return cryptoSvc.DecryptForInstance(ctx, recordID, purpose, encodedEnvelope)
		}
	}
	apiKey, decErr := cfg.ResolveAIEmbeddingsAPIKey(decrypt)
	if decErr != nil {
		if errors.Is(decErr, config.ErrAIEmbeddingsCryptoUnavailable) {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Cannot decrypt %s stored in SQLite because the Master Key or database is unavailable", config.AIEmbeddingsAPIKeyKey),
				Fix:     "Resolve the master_key and database_integrity failures first, or override OUTPOST_AI_EMBEDDINGS_API_KEY via environment or outpost.toml.",
			}
		}
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Failed to decrypt %s stored in SQLite: %s", config.AIEmbeddingsAPIKeyKey, oneLine(decErr.Error())),
			Fix:     "Verify the Master Key matches the database (check master_key) or re-save the embeddings API key in Admin settings, then re-run 'outpost doctor'.",
		}
	}

	isLoopback := outbound.IsAILoopbackURL(u)
	var loadOrigins func(context.Context) ([]string, error)
	var approvedPrivateOrigin bool

	if !isLoopback {
		if store == nil {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Cannot verify outbound policy for external embeddings endpoint %s because the database could not be opened", rawURL),
				Fix:     "Resolve the database_integrity failure first and re-run 'outpost doctor'.",
			}
		}
		origins, loadErr := loadPrivateOrigins(ctx, store)
		if loadErr != nil {
			fix := dbFix(schemaCurrent)
			if errors.Is(loadErr, errInvalidPrivateOriginsJSON) {
				fix = "Re-save the approved private origins list in Admin -> Connected Accounts -> Servers on your own network, then re-run 'outpost doctor'."
			}
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("Failed to read Admin-approved private origins from SQLite: %s", oneLine(loadErr.Error())),
				Fix:     fix,
			}
		}
		approvedPrivateOrigin = isApprovedPrivateOrigin(u, origins)
		loadOrigins = func(callCtx context.Context) ([]string, error) {
			return loadPrivateOrigins(callCtx, store)
		}
	}

	client, err := embeddings.NewClient(embeddings.ClientOptions{
		BaseURL:            rawURL,
		Model:              model,
		APIKey:             apiKey,
		ProbeTimeout:       embeddingsProbeTimeout,
		LoadPrivateOrigins: loadOrigins,
		Network:            embeddingsNet,
	})
	if err != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings client configuration is invalid: %s", sanitizeEmbeddingsError(err, apiKey)),
			Fix:     "Check OUTPOST_AI_EMBEDDINGS_URL, OUTPOST_AI_EMBEDDINGS_MODEL, and OUTPOST_AI_EMBEDDINGS_API_KEY and re-run 'outpost doctor'.",
		}
	}
	defer client.CloseIdleConnections()

	lookupCtx, cancelLookup := context.WithTimeout(ctx, embeddingsProbeTimeout)
	defer cancelLookup()
	isRemotePublic, publicErr := client.IsRemotePublicHost(lookupCtx)
	if publicErr != nil {
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("Cannot resolve external embeddings host %s: %s", u.Hostname(), oneLine(publicErr.Error())),
			Fix:     fmt.Sprintf("Verify DNS resolution and network connectivity for %s from this host, then re-run 'outpost doctor'.", u.Hostname()),
		}
	}

	dims, probeErr := client.Probe(ctx)
	if probeErr != nil {
		return classifyEmbeddingsProbeFailure(
			u,
			client.EndpointURL(),
			model,
			apiKey,
			isLoopback,
			approvedPrivateOrigin,
			isRemotePublic,
			probeErr,
		)
	}

	if isRemotePublic {
		return Check{
			ID:      id,
			Status:  StatusWarning,
			Message: fmt.Sprintf("External embeddings endpoint %s is reachable (model %s, %d dimensions), but targets a public remote host — Note, Drive, and Email text leaves the Instance", client.EndpointURL(), model, dims),
			Fix:     "Switch to the built-in AI helper (ai.embeddings.model_file) or a local/LAN endpoint if Note, Drive, and Email text should stay inside your network; otherwise acknowledge that text is sent to this remote API.",
		}
	}

	if isLoopback {
		return Check{
			ID:      id,
			Status:  StatusPass,
			Message: fmt.Sprintf("External loopback embeddings endpoint %s is reachable (model %s, %d dimensions)", client.EndpointURL(), model, dims),
		}
	}

	return Check{
		ID:      id,
		Status:  StatusPass,
		Message: fmt.Sprintf("External private embeddings endpoint %s is reachable (model %s, %d dimensions; approved private origin %s)", client.EndpointURL(), model, dims, outbound.Origin(u)),
	}
}

func classifyEmbeddingsProbeFailure(
	u *url.URL,
	endpointURL, model, apiKey string,
	isLoopback, approvedPrivateOrigin, isRemotePublic bool,
	probeErr error,
) Check {
	const id = "embeddings"
	origin := outbound.Origin(u)
	host := u.Hostname()
	remoteNote := ""
	if isRemotePublic {
		remoteNote = " (remote public host — Note, Drive, and Email text leaves the Instance)"
	}

	if errors.Is(probeErr, outbound.ErrDestination) {
		if isLoopback {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("External loopback embeddings endpoint %s was blocked by the Instance loopback policy", endpointURL),
				Fix:     fmt.Sprintf("Ensure %s resolves strictly to a loopback address (127.0.0.0/8 or ::1) and does not redirect to another origin.", host),
			}
		}
		_, ipErr := netip.ParseAddr(host)
		if !approvedPrivateOrigin && ipErr != nil && !strings.Contains(host, ".") {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("External embeddings endpoint %s is blocked by the Instance outbound policy (origin %s is not in Admin-approved private origins)", endpointURL, origin),
				Fix:     fmt.Sprintf("Approve %s in Admin -> Connected Accounts -> Servers on your own network, then re-run 'outpost doctor'.", origin),
			}
		}
		if u.Scheme == "http" && !approvedPrivateOrigin && apiKey != "" {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("External embeddings endpoint %s is blocked by the Instance outbound policy (sending ai.embeddings.api_key over plaintext http:// is forbidden unless %s is an Admin-approved private origin)", endpointURL, origin),
				Fix:     fmt.Sprintf("Use https:// for remote endpoints, or if %s is a private LAN/Docker server, approve %s in Admin -> Connected Accounts -> Servers on your own network.", origin, origin),
			}
		}
		if !approvedPrivateOrigin && ipErr != nil {
			return Check{
				ID:      id,
				Status:  StatusFail,
				Message: fmt.Sprintf("External embeddings endpoint %s is blocked by the Instance outbound policy", endpointURL),
				Fix:     fmt.Sprintf("If %s is a private LAN server, approve %s in Admin -> Connected Accounts -> Servers on your own network and re-run 'outpost doctor'; Outpost always blocks loopback, link-local, cloud metadata, and cross-origin redirects.", host, origin),
			}
		}
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings endpoint %s is blocked by the Instance outbound policy", endpointURL),
			Fix:     fmt.Sprintf("Verify DNS records and redirects for %s; Outpost always blocks loopback, link-local, cloud metadata, and cross-origin redirects on external AI endpoints.", origin),
		}
	}

	switch {
	case errors.Is(probeErr, embeddings.ErrUnauthorized):
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings endpoint %s rejected authentication (%s)%s", endpointURL, sanitizeEmbeddingsError(probeErr, apiKey), remoteNote),
			Fix:     "Verify OUTPOST_AI_EMBEDDINGS_API_KEY (ai.embeddings.api_key) and model access permissions, then re-run 'outpost doctor'.",
		}
	case errors.Is(probeErr, embeddings.ErrRateLimited):
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings endpoint %s rate-limited the probe (%s)%s", endpointURL, sanitizeEmbeddingsError(probeErr, apiKey), remoteNote),
			Fix:     "Check quota and rate limits on your embeddings provider and re-run 'outpost doctor'.",
		}
	case errors.Is(probeErr, embeddings.ErrEndpointStatus):
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings endpoint %s returned an error for model %q (%s)%s", endpointURL, model, sanitizeEmbeddingsError(probeErr, apiKey), remoteNote),
			Fix:     fmt.Sprintf("Verify that %s serves OpenAI-compatible /v1/embeddings and that model %q is pulled or available.", endpointURL, model),
		}
	case errors.Is(probeErr, embeddings.ErrInvalidResponse):
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings endpoint %s returned an invalid /v1/embeddings response (%s)%s", endpointURL, sanitizeEmbeddingsError(probeErr, apiKey), remoteNote),
			Fix:     fmt.Sprintf("Verify that %s implements the OpenAI /v1/embeddings response format for model %q.", endpointURL, model),
		}
	default:
		fix := fmt.Sprintf("Verify network connectivity, TLS certificates, and that %s is running and serving model %q.", endpointURL, model)
		if isLoopback {
			fix = fmt.Sprintf("Ensure the local embeddings server is running on %s and serving model %q.", origin, model)
		} else if !approvedPrivateOrigin {
			fix = fmt.Sprintf("Verify network connectivity, DNS, and TLS certificates for %s; if %s is a private LAN server, approve %s in Admin -> Connected Accounts -> Servers on your own network.", endpointURL, host, origin)
		}
		return Check{
			ID:      id,
			Status:  StatusFail,
			Message: fmt.Sprintf("External embeddings endpoint %s probe failed: %s%s", endpointURL, sanitizeEmbeddingsError(probeErr, apiKey), remoteNote),
			Fix:     fix,
		}
	}
}

func loadPrivateOrigins(ctx context.Context, store *db.Store) ([]string, error) {
	var raw string
	err := store.Reader().QueryRowContext(ctx,
		`SELECT private_origins_json FROM sync_provider_settings WHERE singleton = 1`,
	).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	var origins []string
	if err := json.Unmarshal([]byte(raw), &origins); err != nil {
		return nil, fmt.Errorf("%w: %v", errInvalidPrivateOriginsJSON, err)
	}
	return origins, nil
}

func isApprovedPrivateOrigin(u *url.URL, origins []string) bool {
	target := outbound.Origin(u)
	for _, raw := range origins {
		if normalized, err := outbound.PrivateOrigin(strings.TrimSpace(raw)); err == nil && normalized == target {
			return true
		}
	}
	return false
}

func sanitizeEmbeddingsError(err error, apiKey string) string {
	if err == nil {
		return ""
	}
	msg := oneLine(err.Error())
	if apiKey != "" {
		msg = strings.ReplaceAll(msg, apiKey, config.RedactedValue)
	}
	return msg
}
