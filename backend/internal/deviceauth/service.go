package deviceauth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gluonfield/jaz/backend/internal/storage"
)

var (
	ErrUnauthorized     = errors.New("device token is missing or invalid")
	ErrApprovalRequired = errors.New("device approval required")
	ErrForbidden        = errors.New("device is not allowed")
	ErrPairingExpired   = errors.New("pairing request expired")
	ErrInvalidIdentity  = errors.New("device identity is invalid")
)

const (
	PrincipalRoot   = "root"
	PrincipalDevice = "device"
)

const pairingTTL = 10 * time.Minute

type Store interface {
	ListDevices() ([]storage.Device, error)
	CountApprovedDevices() (int, error)
	LoadDevice(id string) (storage.Device, error)
	LoadDeviceByTokenHash(string) (storage.Device, error)
	SaveApprovedDevice(storage.SaveApprovedDevice) (storage.Device, error)
	UpdateDeviceSeen(id, ip, userAgent string, at time.Time) error
	BindDeviceUser(id, user string) (bool, error)
	RevokeDevice(id string, at time.Time) (storage.Device, error)
	CreateDevicePairing(storage.CreateDevicePairing) (storage.DevicePairing, error)
	LoadDevicePairing(id string) (storage.DevicePairing, string, error)
	ListDevicePairings(time.Time) ([]storage.DevicePairing, error)
	ApproveDevicePairing(id string, at time.Time) (storage.DevicePairing, error)
	ClaimDevicePairing(id, secretHash, tokenHash string, at time.Time) error
	RejectDevicePairing(id string, at time.Time) (storage.DevicePairing, error)
}

type Service struct {
	requireProof bool
	// origins are the normalized origins clients reach this server on; proofs
	// and client assertions must name one of them or, on a direct loopback
	// request, its own origin.
	origins []string
	store   Store
	access  access
	proofs  spentProofs
	tokens  accessTokens
	// proxy names whom access tokens are issued to and who owns the host;
	// nil without a trusted auth proxy.
	proxy *trustedProxy
	now   func() time.Time
}

type SeenInfo struct {
	IP        string
	UserAgent string
}

type DeviceIdentity struct {
	DeviceID  string
	PublicKey string
}

type DeviceProfile struct {
	Name       string
	Kind       string
	Platform   string
	Family     string
	Model      string
	AppVersion string
}

type Registration struct {
	Identity DeviceIdentity
	Profile  DeviceProfile
	Seen     SeenInfo
	Proof    Proof
	// ProxyJWT is the trusted auth proxy's JWT; a host owner's pairing
	// request is approved at once.
	ProxyJWT string
}

type Principal struct {
	Kind            string `json:"kind"`
	DeviceID        string `json:"device_id,omitempty"`
	EnrollmentToken string `json:"-"`
	CredentialHash  string `json:"-"`
	// Owner marks a device whose access token was issued to a host owner the
	// trusted auth proxy vouched for.
	Owner bool `json:"-"`
}

// Manages reports whether the principal may manage devices and enrollment.
func (p Principal) Manages() bool {
	return p.Kind == PrincipalRoot || p.Owner
}

type RegisterResult struct {
	Device        storage.Device         `json:"device"`
	Token         string                 `json:"token,omitempty"`
	Pairing       *storage.DevicePairing `json:"pairing,omitempty"`
	PairingSecret string                 `json:"pairing_secret,omitempty"`
}

type PairingPoll struct {
	Pairing storage.DevicePairing `json:"pairing"`
	Token   string                `json:"token,omitempty"`
}

type contextKey struct{}

func New(store Store) *Service {
	return &Service{store: store, now: func() time.Time { return time.Now().UTC() }}
}

// NewProofMode returns a Service whose devices prove possession of their key
// with a DPoP proof on every request and remote registration, and hold no
// long-lived token but access tokens from IssueAccessToken. origins are the
// origins clients reach this server on; a non-zero proxy issues those tokens
// only to the users it vouches for.
func NewProofMode(store Store, origins []string, proxy ProxyConfig) (*Service, error) {
	if len(origins) == 0 {
		return nil, errors.New("origins: proof mode needs the origins clients reach this server on")
	}
	s := New(store)
	s.requireProof = true
	for _, raw := range origins {
		origin := normalizeOrigin(strings.TrimSpace(raw))
		if origin == "" {
			return nil, fmt.Errorf("origins: %q is not an http(s) origin", raw)
		}
		s.origins = append(s.origins, origin)
	}
	proxy.Header, proxy.JWKS, proxy.Issuer, proxy.Audience = strings.TrimSpace(proxy.Header), strings.TrimSpace(proxy.JWKS), strings.TrimSpace(proxy.Issuer), strings.TrimSpace(proxy.Audience)
	if proxy.IsZero() {
		return s, nil
	}
	if proxy.Header == "" || proxy.JWKS == "" || proxy.Issuer == "" || proxy.Audience == "" {
		return nil, errors.New("proxy: needs header, jwks, issuer and audience")
	}
	s.proxy = &trustedProxy{
		header:    proxy.Header,
		issuer:    &jwtIssuer{jwks: proxy.JWKS, issuer: proxy.Issuer, audience: proxy.Audience, client: &http.Client{Timeout: 10 * time.Second}},
		users:     proxy.Users,
		roles:     proxy.Roles,
		roleClaim: proxy.RoleClaim,
	}
	return s, nil
}

// ProxyHeader names the request header a trusted auth proxy sends its JWT in.
func (s *Service) ProxyHeader() string {
	if s.proxy == nil {
		return ""
	}
	return s.proxy.header
}

func (s *Service) RequireProof() bool {
	return s.requireProof
}

func WithPrincipal(ctx context.Context, principal Principal) context.Context {
	return context.WithValue(ctx, contextKey{}, principal)
}

func PrincipalFromContext(ctx context.Context) (Principal, bool) {
	principal, ok := ctx.Value(contextKey{}).(Principal)
	return principal, ok
}

func (s *Service) ApprovedDeviceCount() (int, error) {
	return s.store.CountApprovedDevices()
}

func (s *Service) Authenticate(token string, proof Proof, seen SeenInfo) (Principal, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return Principal{}, ErrUnauthorized
	}
	device, err := s.loadCredential(TokenHash(token))
	if errors.Is(err, ErrTokenInvalid) {
		return Principal{}, err
	}
	if err != nil {
		return Principal{}, ErrUnauthorized
	}
	switch device.Status {
	case storage.DeviceStatusApproved:
		if err := s.verifyProof(proof, device.PublicKey, TokenHash(token)); err != nil {
			return Principal{}, err
		}
		seen = normalizeSeenInfo(seen)
		_ = s.store.UpdateDeviceSeen(device.ID, seen.IP, seen.UserAgent, s.now())
		return Principal{Kind: PrincipalDevice, DeviceID: device.ID, CredentialHash: TokenHash(token), Owner: s.ownerToken(TokenHash(token))}, nil
	case storage.DeviceStatusPending:
		return Principal{}, ErrApprovalRequired
	default:
		return Principal{}, ErrForbidden
	}
}

func (s *Service) Register(reg Registration) (RegisterResult, error) {
	s.access.mu.Lock()
	defer s.access.mu.Unlock()
	var err error
	reg, err = s.acceptRegistration(reg)
	if err != nil {
		return RegisterResult{}, err
	}
	count, err := s.store.CountApprovedDevices()
	if err != nil {
		return RegisterResult{}, err
	}
	if count == 0 {
		return s.saveApprovedDevice(reg)
	}
	pairing, secret, err := s.createPairing(reg)
	if err != nil {
		return RegisterResult{}, err
	}
	return RegisterResult{Device: pairing.Device, Pairing: &pairing, PairingSecret: secret}, nil
}

func (s *Service) RegisterApproved(reg Registration) (RegisterResult, error) {
	s.access.mu.Lock()
	defer s.access.mu.Unlock()
	var err error
	reg, err = normalizeRegistration(reg)
	if err != nil {
		return RegisterResult{}, err
	}
	return s.saveApprovedDevice(reg)
}

func (s *Service) CreatePairing(reg Registration) (storage.DevicePairing, string, error) {
	var err error
	reg, err = s.acceptRegistration(reg)
	if err != nil {
		return storage.DevicePairing{}, "", err
	}
	pairing, secret, err := s.createPairing(reg)
	if err == nil && s.ownerRequest(reg.ProxyJWT) {
		pairing, err = s.ApprovePairing(pairing.ID)
	}
	return pairing, secret, err
}

func (s *Service) createPairing(reg Registration) (storage.DevicePairing, string, error) {
	secret, err := newToken()
	if err != nil {
		return storage.DevicePairing{}, "", err
	}
	now := s.now()
	device := storage.Device{
		ID:         reg.Identity.DeviceID,
		Name:       reg.Profile.Name,
		Kind:       reg.Profile.Kind,
		PublicKey:  reg.Identity.PublicKey,
		Platform:   reg.Profile.Platform,
		Family:     reg.Profile.Family,
		Model:      reg.Profile.Model,
		CreatedAt:  now,
		LastSeenIP: reg.Seen.IP,
		UserAgent:  reg.Seen.UserAgent,
		AppVersion: reg.Profile.AppVersion,
		Status:     storage.DeviceStatusPending,
	}
	pairing, err := s.store.CreateDevicePairing(storage.CreateDevicePairing{
		ID:         newID("pair"),
		Device:     device,
		SecretHash: TokenHash(secret),
		CreatedAt:  now,
		ExpiresAt:  now.Add(pairingTTL),
		Policy: storage.PairingPolicy{
			RecentAfter:  now.Add(-time.Minute),
			RecentLimit:  5,
			PendingLimit: 32,
			RetainAfter:  now.Add(-24 * time.Hour),
		},
	})
	return pairing, secret, err
}

func (s *Service) PollPairing(id, secret string) (PairingPoll, error) {
	pairing, secretHash, err := s.store.LoadDevicePairing(strings.TrimSpace(id))
	if err != nil {
		return PairingPoll{}, err
	}
	if subtle.ConstantTimeCompare([]byte(secretHash), []byte(TokenHash(secret))) != 1 {
		return PairingPoll{}, ErrUnauthorized
	}
	if !s.now().Before(pairing.ExpiresAt) {
		return PairingPoll{Pairing: pairing}, ErrPairingExpired
	}
	if pairing.Status == storage.PairingStatusApproved {
		s.access.mu.Lock()
		defer s.access.mu.Unlock()
		token, tokenHash, err := s.deviceCredential(pairing.DeviceID)
		if err != nil {
			return PairingPoll{}, err
		}
		if err := s.store.ClaimDevicePairing(pairing.ID, secretHash, tokenHash, s.now()); err != nil {
			return PairingPoll{}, ErrUnauthorized
		}
		pairing.Device.Status = storage.DeviceStatusApproved
		pairing.Device.ApprovedAt = s.now()
		s.cancelAccessLocked(pairing.DeviceID)
		return PairingPoll{Pairing: pairing, Token: token}, nil
	}
	return PairingPoll{Pairing: pairing}, nil
}

func (s *Service) ApprovePairing(id string) (storage.DevicePairing, error) {
	return s.store.ApproveDevicePairing(strings.TrimSpace(id), s.now())
}

func (s *Service) RejectPairing(id string) (storage.DevicePairing, error) {
	return s.store.RejectDevicePairing(strings.TrimSpace(id), s.now())
}

func (s *Service) RevokeDevice(id string) (storage.Device, error) {
	s.access.mu.Lock()
	defer s.access.mu.Unlock()
	device, err := s.store.RevokeDevice(strings.TrimSpace(id), s.now())
	if err == nil {
		s.cancelAccessLocked(device.ID)
	}
	return device, err
}

func (s *Service) List() ([]storage.Device, []storage.DevicePairing, error) {
	devices, err := s.store.ListDevices()
	if err != nil {
		return nil, nil, err
	}
	pairings, err := s.store.ListDevicePairings(s.now().Add(-24 * time.Hour))
	if err != nil {
		return nil, nil, err
	}
	for i := range pairings {
		if pairings[i].Status == storage.PairingStatusPending && !s.now().Before(pairings[i].ExpiresAt) {
			pairings[i].Status = storage.PairingStatusExpired
		}
	}
	return devices, pairings, nil
}

func TokenHash(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func normalizeSeenInfo(seen SeenInfo) SeenInfo {
	seen.IP = strings.TrimSpace(seen.IP)
	seen.UserAgent = strings.TrimSpace(seen.UserAgent)
	return seen
}

func normalizeProfile(profile DeviceProfile) DeviceProfile {
	profile.Name = strings.TrimSpace(profile.Name)
	if profile.Name == "" {
		profile.Name = "Jaz device"
	}
	profile.Kind = strings.TrimSpace(profile.Kind)
	switch profile.Kind {
	case storage.DeviceKindDesktop, storage.DeviceKindMobile, storage.DeviceKindBrowser, storage.DeviceKindCLI:
	default:
		profile.Kind = storage.DeviceKindDesktop
	}
	profile.AppVersion = strings.TrimSpace(profile.AppVersion)
	profile.Platform = strings.TrimSpace(profile.Platform)
	profile.Family = strings.TrimSpace(profile.Family)
	profile.Model = strings.TrimSpace(profile.Model)
	return profile
}

func normalizeRegistration(reg Registration) (Registration, error) {
	reg.Profile = normalizeProfile(reg.Profile)
	reg.Seen = normalizeSeenInfo(reg.Seen)
	publicKey, deviceID, err := normalizeDeviceIdentity(reg.Identity.PublicKey, reg.Identity.DeviceID)
	if err != nil {
		return Registration{}, err
	}
	reg.Identity.PublicKey = publicKey
	reg.Identity.DeviceID = deviceID
	return reg, nil
}

// acceptRegistration normalizes a registration that arrives without a host
// credential, so its key must be proven before a device record carries it.
func (s *Service) acceptRegistration(reg Registration) (Registration, error) {
	reg, err := normalizeRegistration(reg)
	if err != nil {
		return Registration{}, err
	}
	return reg, s.verifyProof(reg.Proof, reg.Identity.PublicKey, "")
}

func (s *Service) saveApprovedDevice(reg Registration) (RegisterResult, error) {
	token, tokenHash, err := s.deviceCredential(reg.Identity.DeviceID)
	if err != nil {
		return RegisterResult{}, err
	}
	now := s.now()
	device, err := s.store.SaveApprovedDevice(storage.SaveApprovedDevice{
		ID:         reg.Identity.DeviceID,
		Name:       reg.Profile.Name,
		Kind:       reg.Profile.Kind,
		PublicKey:  reg.Identity.PublicKey,
		Platform:   reg.Profile.Platform,
		Family:     reg.Profile.Family,
		Model:      reg.Profile.Model,
		TokenHash:  tokenHash,
		CreatedAt:  now,
		ApprovedAt: now,
		LastSeenAt: now,
		LastSeenIP: reg.Seen.IP,
		UserAgent:  reg.Seen.UserAgent,
		AppVersion: reg.Profile.AppVersion,
	})
	if err != nil {
		return RegisterResult{}, err
	}
	s.cancelAccessLocked(device.ID)
	return RegisterResult{Device: device, Token: token}, nil
}

func normalizeDeviceIdentity(publicKey, deviceID string) (string, string, error) {
	raw, err := decodeRawPublicKey(publicKey)
	if err != nil || keyVerifier("EdDSA", raw) == nil && keyVerifier("ES256", raw) == nil {
		return "", "", ErrInvalidIdentity
	}
	sum := sha256.Sum256(raw)
	expected := hex.EncodeToString(sum[:])
	deviceID = strings.ToLower(strings.TrimSpace(deviceID))
	if deviceID != expected {
		return "", "", ErrInvalidIdentity
	}
	return base64.RawURLEncoding.EncodeToString(raw), expected, nil
}

func decodeRawPublicKey(value string) ([]byte, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, ErrInvalidIdentity
	}
	if raw, err := base64.RawURLEncoding.DecodeString(value); err == nil {
		return raw, nil
	}
	return base64.URLEncoding.DecodeString(value)
}

func newToken() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "jaz_" + base64.RawURLEncoding.EncodeToString(b[:]), nil
}

func newID(prefix string) string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%s_%d", prefix, time.Now().UTC().UnixNano())
	}
	return prefix + "_" + base64.RawURLEncoding.EncodeToString(b[:])
}
