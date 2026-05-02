const express = require("express");
const axios = require("axios");
const cors = require("cors");
require("dotenv").config();

const app = express();

// app.use(cors(
//   {
//     origin: [
//       'chrome-extension://geamlpkenlmiflepfnlmkhkgbbpmhpcp'
//     ],
//     methods: ["POST"],
//     allowedHeaders: ["Content-Type"]
//   }
// )); // allow frontend to call backend

app.use(express.json());

const PORT = process.env.PORT

const TMT_API = process.env.TMT_API
const TMT_TOKEN = process.env.TMT_TOKEN

const GROQ_API = process.env.GROQ_API
const GROQ_URL = process.env.GROQ_URL

app.post("/tmtapi", async (req, res) => {
  try {
    const { text, src_lang, tgt_lang } = req.body;

    // Validate input 
    if (!text) {
      return res.status(400).json({ 
        message_type: "FAIL", 
        message: "text, src_lang and tgt_lang are all required" 
      });
    }

    const response = await axios.post(
      TMT_API,
      {
        text: text,
        src_lang: src_lang || "en",
        tgt_lang: tgt_lang || "ne"
      },
      {
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${TMT_TOKEN}`
        }
      }
    );

    const result = response.data;

    res.status(200).json({
      message_type: result.message_type, 
      output: result.output,    
      src_lang: result.src_lang,
      target_lang: result.target_lang,
      timestamp: result.timestamp,
      message: result.message,
      input: result.input
    });

  } catch (err) {
    const errorMessage = err.response?.data?.message || err.message;
    console.error("[Backend Error]:", errorMessage);

    res.status(err.response?.status || 500).json({ 
      message_type: "FAIL", 
      message: errorMessage 
    });
  }
});
app.get("/groq", async (req, res) => {
  try {
    
    

  } catch (err) {
    
  }
});


app.listen(PORT, () => {
  console.log("Backend running on port 5000");
});