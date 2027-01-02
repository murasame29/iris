package gitea

import (
	"encoding/base64"
	"strings"
)

func base64Basic(user, token string) string {
	return base64.StdEncoding.EncodeToString([]byte(user + ":" + token))
}

// redact は出力からトークンとその符号化形を取り除く。
func redact(s string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			s = strings.ReplaceAll(s, secret, "***")
		}
	}
	return s
}
