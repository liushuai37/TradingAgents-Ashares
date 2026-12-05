package cn.tradingagents.marketdata.query;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.List;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** A cursor carries a keyset position and the upper publication of its page sequence. */
final class QueryCursor {
    enum Mode { PAGE, CHANGE_PAGE, RESUME }
    record State(String epoch, long upper, String scope, Mode mode, List<String> keys) {}

    private final ObjectMapper json;
    private final SecretKeySpec key;
    private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();

    QueryCursor(ObjectMapper json, String secret) {
        this.json = json;
        byte[] bytes = secret.getBytes(StandardCharsets.UTF_8);
        if (bytes.length < 32) throw new IllegalArgumentException("market.cursor-secret requires at least 32 UTF-8 bytes");
        key = new SecretKeySpec(bytes, "HmacSHA256");
    }

    String scope(String principal, String kind, List<String> symbols, String from, String to, String part) {
        try {
            byte[] canonical = json.writeValueAsBytes(List.of("market-read-v1", principal, kind, symbols, from, to, part));
            return ENCODER.encodeToString(MessageDigest.getInstance("SHA-256").digest(canonical));
        } catch (Exception e) {
            throw new IllegalStateException("Unable to bind cursor to request", e);
        }
    }

    String encode(State state) {
        try {
            byte[] body = json.writeValueAsBytes(state);
            return ENCODER.encodeToString(body) + "." + ENCODER.encodeToString(mac(body));
        } catch (Exception e) {
            throw new IllegalStateException("Unable to sign cursor", e);
        }
    }

    State decode(String token, String scope) {
        if (token == null) return null;
        if (token.length() > 4096) throw QueryException.invalid("Invalid cursor.");
        State state;
        try {
            String[] pieces = token.split("\\.", -1);
            if (pieces.length != 2) throw new IllegalArgumentException();
            byte[] body = Base64.getUrlDecoder().decode(pieces[0]);
            byte[] signature = Base64.getUrlDecoder().decode(pieces[1]);
            if (!ENCODER.encodeToString(body).equals(pieces[0]) || !ENCODER.encodeToString(signature).equals(pieces[1])
                    || !MessageDigest.isEqual(mac(body), signature)) throw new IllegalArgumentException();
            state = json.readValue(body, State.class);
            if (state.keys() == null || state.mode() == null || state.upper() < 0) throw new IllegalArgumentException();
        } catch (Exception ignored) {
            throw QueryException.invalid("Invalid cursor.");
        }
        if (!scope.equals(state.scope())) throw QueryException.mismatch();
        return state;
    }

    private byte[] mac(byte[] bytes) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(key);
        return mac.doFinal(bytes);
    }
}
